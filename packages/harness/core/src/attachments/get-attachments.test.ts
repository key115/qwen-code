/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: attachments/get-attachments.ts の getAttachmentMessages()
// （getAttachments() で添付を集め、AttachmentMessage に包んで返す関数）の結合的なテスト。
// 主に次の 4 グループを検証する:
//   1. getAttachmentMessages: @メンション（ファイル・MCP リソース）の並列読み込みと順序、
//      auto モード／plan モード／UltraCode（ワークフロー）関連リマインダーの出し分け
//   2. deferred post-compact re-announcements: 会話圧縮（compaction）後に再告知を
//      保留していた添付（遅延 MCP ツール一覧・plan_mode）を、次のターンで 1 回だけ出すこと
//   3. queued command pasted images: ターン実行中にキューへ積まれたコマンドの貼り付け画像を
//      縮小・アップロードして URL 参照に置き換える（base64 をそのまま LLM に送らない）こと
//   4. queued command SDK images: SDK 経由で送られたインライン画像についての同様の処理
// 一時ディレクトリに実ファイルを作り、画像処理と画像アップロードの部分だけモックする。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlanStateManager } from '../plan/planStateManager.js';
import { PermissionModes, type PermissionMode } from '../permissions/manager/decision/index.js';
import type { TestPermissionManager } from '../test-utils/config.js';
import { WORKFLOW_TOOL_NAME } from '../tools/tool-names.js';
import {
  ImageResizeError,
  maybeResizeAndDownsampleImageBuffer,
} from '../utils/imageReader.js';
import type { Config } from '../config/config.js';
import type { ImagePrepareRequest } from '../hooks/imagePrepare.js';
import type { ModelImageBlock } from '../provider/modelStreamRequest.js';
// 【補足】画像アップロード処理（ImagePrepare フック）の代わりとなるモック関数。
// 各テストで「URL を返す」「base64 のまま返す」「中断されるまで待つ」などの振る舞いを差し込む。
const prepareImage = vi.fn<(block: ModelImageBlock, options?: { signal?: AbortSignal }) => Promise<ModelImageBlock>>();
// 【補足】画像準備（アップロード）に必要な部分だけを持つ偽の Config を作る。
// - getModelProviderManager: メインモデルが 'qwen-provider'（内部プロバイダー）であると答える。
// - getHookSystem().fireImagePrepareEvent: 各画像を prepareImage モックに通す。
//   enabled=false のときはフック無し（カスタムプロバイダーでアップロード無効）を模擬し、
//   画像をそのまま返す。failureMode === 'throw' で URL が返らなかった場合は例外にして、
//   「アップロード失敗 → テキスト注記に縮退」の経路を再現する。
// `as unknown as Config` は必要なメソッドだけの部分オブジェクトを Config として扱うためのキャスト。
function imageConfig(enabled = true): Config {
  return {
    getModelProviderManager: () => ({ getMainModel: async () => ({ source: 'qwen-provider', key: 'test' }) }),
    getHookSystem: () => ({
      fireImagePrepareEvent: async (input: ImagePrepareRequest, signal?: AbortSignal) => Promise.all(input.images.map(async block => {
        if (!enabled) return block;
        const result = await prepareImage(block, { signal });
        signal?.throwIfAborted();
        if (input.failureMode === 'throw' && result.source.type !== 'url') throw new Error('image upload did not return a URL');
        return result;
      })),
    }),
  } as unknown as Config;
}
import type { QueuedCommand } from './types.js';
import { McpLazyToolsDeltaAttachment } from './models/mcp-attachments.js';
import { PlanModeAttachment } from './models/plan-attachments.js';
import {
  createAttachmentContext,
  getAttachmentMessages,
} from './get-attachments.js';

// 【補足】画像の縮小・ダウンサンプリング（maybeResizeAndDownsampleImageBuffer）だけを
// モックに差し替える部分モック。実際の画像デコードをせずに成功・失敗を制御するため。
// ImageResizeError など他のエクスポートは本物を使う。
vi.mock('../utils/imageReader.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/imageReader.js')>();
  return {
    ...actual,
    maybeResizeAndDownsampleImageBuffer: vi.fn(),
  };
});


// 【補足】各テスト後に偽タイマー（vi.useFakeTimers）を本物に戻し、モックの呼び出し履歴を消す。
// 戻し忘れると後続テストの setTimeout が進まなくなる。
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

/** A permission module that only reports its mode — enough for the generators. （権限モードを返すだけの権限モジュール。ジェネレーターにはこれで十分） */
function permissionInMode(mode: PermissionMode): TestPermissionManager {
  return {
    getPermissionMode: () => mode,
  } as unknown as TestPermissionManager;
}

// 【補足】ユーザー入力（人間のターン）や inter-turn（input === null）で、どの添付が
// どの条件で出る／出ないかを検証するグループ。
describe('getAttachmentMessages', () => {
  // 【補足】'@notes.txt'（ファイル）と '@docs:doc://schema'（MCP リソース）を同時にメンションし、
  //   - MCP リソースの読み込み開始時点ではまだファイルが既読になっていない
  //     （= 両者が逐次ではなく並列に処理されている）こと
  //   - それでも出力順は入力どおり「file → mcp_resource」に保たれること
  // を確認する。並列化で速くしつつ、LLM に渡す順序は決定的に保つという設計の検証。
  it('reads MCP resources alongside files while preserving attachment order', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-mention-parallel-'));
    try {
      const filename = path.join(tempDir, 'notes.txt');
      writeFileSync(filename, 'file content');
      const ctx = createAttachmentContext(tempDir);
      let fileReadWhenResourceStarted: boolean | undefined;
      const messages = await getAttachmentMessages(
        '@notes.txt @docs:doc://schema',
        ctx,
        [],
        null,
        { skipSkillDiscovery: true },
        {
          mcpResources: {
            findResource: () => ({
              serverName: 'docs',
              uri: 'doc://schema',
              name: 'Schema',
              discoveredAt: Date.now(),
            }),
            canUseServer: () => true,
            readResource: async () => {
              fileReadWhenResourceStarted = ctx.readFileState.has(filename);
              return { contents: [{ uri: 'doc://schema', text: 'schema' }] };
            },
          },
        },
      );

      expect(fileReadWhenResourceStarted).toBe(false);
      expect(ctx.readFileState.has(filename)).toBe(true);
      expect(messages.slice(0, 2).map((message) => message.attachment)).toEqual([
        expect.objectContaining({ type: 'file', content: 'file content' }),
        expect.objectContaining({ type: 'mcp_resource', uri: 'doc://schema' }),
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】権限モードが Auto（ツール実行を自動承認するモード）のとき、人間のターンで
  // auto_mode リマインダー（full 版）が入り、Default モードでは入らないことを確認する。
  // planStateManager は「plan モードではない」と答えるだけの最小スタブ。
  it('injects the auto-mode reminder on a human turn in auto mode', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-auto-reminder-'));
    try {
      const ctx = createAttachmentContext(tempDir);
      ctx.permission = permissionInMode(PermissionModes.Auto);
      const planStateManager = {
        get isActive() {
          return false;
        },
        consumeReentryFlag: () => false,
        consumeExitAttachmentFlag: () => false,
        incrementTurnsSincePlanExit: () => {},
        shouldSendVerifyReminder: () => false,
      } as unknown as PlanStateManager;

      const inAuto = await getAttachmentMessages(
        'do the thing',
        ctx,
        [],
        [],
        { isMainThread: true },
        { plansDir: tempDir, sessionId: 'session-1' },
        planStateManager,
      );

      expect(inAuto).toContainEqual(
        expect.objectContaining({
          type: 'attachment',
          attachment: { type: 'auto_mode', reminderType: 'full' },
        }),
      );

      const defaultCtx = createAttachmentContext(tempDir);
      defaultCtx.permission = permissionInMode(PermissionModes.Default);
      const inDefault = await getAttachmentMessages(
        'do the thing',
        defaultCtx,
        [],
        [],
        { isMainThread: true },
        { plansDir: tempDir, sessionId: 'session-2' },
        planStateManager,
      );

      expect(
        inDefault.some(
          (m) =>
            m.type === 'attachment' && m.attachment.type === 'auto_mode',
        ),
      ).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】createAttachmentContext() の第 3 引数で isMainAgent: false を指定でき、
  // サブエージェント（フォークされたエージェント）用のコンテキストとして作れることを確認する。
  it('allows callers to mark an attachment context as subagent-owned', () => {
    const ctx = createAttachmentContext('/workspace', 'fork-agent-1', {
      isMainAgent: false,
    });

    expect(ctx).toMatchObject({
      cwd: '/workspace',
      agentId: 'fork-agent-1',
      isMainAgent: false,
    });
  });

  // 【補足】inter-turn（input === null、ツール実行後の継続）での plan_mode リマインダーは、
  // 権限モードではなく planStateManager.isActive（plan 状態）で判断されることを確認する。
  // plan モードに入った直後（planModeJustEntered）なら full 版が 1 件だけ出て、
  // そのフラグが消費され（false に戻る）、「このターンで疎な（sparse）リマインダーを出した」
  // フラグが立つこと。これで同じリマインダーが同一ターン内で重複しない。
  it('uses plan state, not permission mode, for inter-turn plan reminders', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-plan-interturn-'));
    try {
      const planFilePath = path.join(tempDir, 'session-plan.md');
      const ctx = createAttachmentContext(tempDir);
      ctx.currentPlanFilePath = planFilePath;
      ctx.planModeJustEntered = true;

      const planStateManager = {
        get isActive() {
          return true;
        },
      } as unknown as PlanStateManager;

      const messages = await getAttachmentMessages(
        null,
        ctx,
        [],
        [],
        { isMainThread: true },
        {
          plansDir: tempDir,
          sessionId: 'session-1',
        },
        planStateManager,
      );

      expect(messages).toEqual([
        expect.objectContaining({
          type: 'attachment',
          attachment: {
            type: 'plan_mode',
            reminderType: 'full',
            isActive: true,
            isSubAgent: false,
            planFilePath,
            planExists: false,
          },
        }),
      ]);
      expect(ctx.planModeJustEntered).toBe(false);
      expect(ctx.interTurnSparseEmittedThisTurn).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】ローカル TUI で入力されたプロンプトに 'ultracode' キーワードが含まれ、
  // ワークフローツールが有効なら、workflow_keyword_request リマインダーが入ること。
  it('injects a workflow reminder for a local-TUI ultracode keyword', async () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), 'test-workflow-reminder-'),
    );
    try {
      const ctx = createAttachmentContext(tempDir);

      const messages = await getAttachmentMessages(
        'Please ultracode this repository audit.',
        ctx,
        [],
        [],
        { isMainThread: true, isTuiPrompt: true },
        {
          toolRegistry: {
            hasToolEnabled: (name: string) => name === WORKFLOW_TOOL_NAME,
          },
        },
      );

      expect(messages).toContainEqual(
        expect.objectContaining({
          type: 'attachment',
          attachment: { type: 'workflow_keyword_request' },
        }),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】キーワード判定は、スラッシュコマンド展開「前」の入力（preExpansionInput）で行うこと。
  // '/deep-research' を展開した結果の本文に 'ultracode' が含まれていても、ユーザーが
  // 実際に打ったのは '/deep-research' なのでリマインダーは出さない（誤検知の防止）。
  it('uses pre-expansion input for workflow keyword reminders', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-workflow-reminder-'));
    try {
      const ctx = createAttachmentContext(tempDir);

      const messages = await getAttachmentMessages(
        'Run ultracode with the expanded deep-research workflow.',
        ctx,
        [],
        [],
        {
          isMainThread: true,
          isTuiPrompt: true,
          preExpansionInput: '/deep-research',
        },
        {
          toolRegistry: {
            hasToolEnabled: (name: string) => name === WORKFLOW_TOOL_NAME,
          },
        },
      );

      expect(messages).not.toContainEqual(
        expect.objectContaining({
          type: 'attachment',
          attachment: { type: 'workflow_keyword_request' },
          }),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】TUI 以外の入口（isTuiPrompt: false）から来たテキストでは、キーワードがあっても
  // リマインダーを出さないこと。外部から届く文章で勝手にワークフローが誘発されるのを防ぐ。
  it('does not infer the ultracode keyword from non-TUI transport text', async () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), 'test-workflow-reminder-'),
    );
    try {
      const messages = await getAttachmentMessages(
        'ultracode audit this repository',
        createAttachmentContext(tempDir),
        [],
        [],
        { isMainThread: true, isTuiPrompt: false },
        {
          toolRegistry: {
            hasToolEnabled: (name: string) => name === WORKFLOW_TOOL_NAME,
          },
        },
      );

      expect(
        messages.some(
          (message) =>
            message.type === 'attachment' &&
            message.attachment.type === 'workflow_keyword_request',
        ),
      ).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】suppressWorkflowKeyword: true は「このターン限りのキーワードリマインダー」だけを
  // 抑止し、UltraCode がセッション単位で有効なときの案内（ultra_effort_enter）は出し続けること。
  it('suppresses only the one-turn keyword reminder, not session guidance', async () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), 'test-ultracode-session-'),
    );
    try {
      const messages = await getAttachmentMessages(
        'ultracode audit this repository',
        createAttachmentContext(tempDir),
        [],
        [],
        {
          isMainThread: true,
          isTuiPrompt: true,
          suppressWorkflowKeyword: true,
          ultracodeActive: true,
          ultracodeRegularUserPrompt: true,
        },
        {
          toolRegistry: {
            hasToolEnabled: (name: string) => name === WORKFLOW_TOOL_NAME,
          },
        },
      );

      expect(
        messages.some(
          (message) =>
            message.type === 'attachment' &&
            message.attachment.type === 'workflow_keyword_request',
        ),
      ).toBe(false);
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: 'attachment',
          attachment: { type: 'ultra_effort_enter', reminderType: 'full' },
        }),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】ユーザーが打った通常のプロンプトではない内部入力（<task-notification> など、
  // ultracodeRegularUserPrompt: false）では、UltraCode の開始/終了リマインダーを入れないこと。
  it('does not inject UltraCode session reminders on internal input', async () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), 'test-ultracode-internal-'),
    );
    try {
      const messages = await getAttachmentMessages(
        '<task-notification>done</task-notification>',
        createAttachmentContext(tempDir),
        [],
        [],
        {
          ultracodeActive: true,
          ultracodeRegularUserPrompt: false,
        },
      );

      expect(
        messages.some(
          (message) =>
            message.type === 'attachment' &&
            (message.attachment.type === 'ultra_effort_enter' ||
              message.attachment.type === 'ultra_effort_exit'),
        ),
      ).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// 【補足】会話圧縮（compaction）後、それまでに告知済みだった情報（遅延ロード MCP ツールの一覧、
// plan モード状態など）は履歴から消えるため、再告知が必要になる。再告知の添付は
// ctx.pendingPostCompactDeltaAttachments に一旦積まれ（保留）、次に getAttachments() が
// 呼ばれたとき（人間のターンでもツール継続でも）に 1 回だけ吐き出される（drain）。
// このグループはその「1 回だけ」「新しい差分より前に」「重複しない」性質を検証する。
describe('deferred post-compact re-announcements', () => {
  // 【補足】保留中の再告知添付（遅延 MCP ツールカタログの初回告知 = isInitial: true）を作る。
  function queuedCatalog(toolNames: string[]) {
    return new McpLazyToolsDeltaAttachment({
      type: 'mcp_lazy_tools_delta',
      content: 'catalog',
      isInitial: true,
      addedNames: toolNames,
      removedNames: [],
    });
  }

  // 【補足】MCP クライアントマネージャーのスタブ。'files' サーバーが持つ遅延ツール名一覧を返す。
  // 関数で渡すのは、呼び出し時点の一覧をテストごとに変えられるようにするため。
  function lazyContext(toolNames: () => string[]) {
    return {
      mcpClientManager: {
        getConnectedServerInstructions: () => [],
        getLazyMcpServerSnapshot: () => [
          { serverName: 'files', toolNames: toolNames() },
        ],
      },
    };
  }

  // 【補足】結果から mcp_lazy_tools_delta 添付だけを抜き出す。
  // `Awaited<ReturnType<typeof f>>` は「f の戻り値 Promise を解いた型」を表す TS の型操作。
  function lazyReminders(
    messages: Awaited<ReturnType<typeof getAttachmentMessages>>,
  ) {
    return messages.filter(
      (m) =>
        m.type === 'attachment' && m.attachment.type === 'mcp_lazy_tools_delta',
    );
  }

  // 【補足】圧縮後にツール継続のターンが一度も走らなかった場合でも、次の人間のターンで
  // 保留分が出され（pendingPostCompactDeltaAttachments が null になる）、
  // その次のターンではもう出ないこと。ツール名が告知済みでも差分は空なので重複しない。
  it('drains on the next human turn when the tool continuation never ran', async () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    ctx.announcedLazyMcpTools.add('mcp__files__read');
    const catalog = queuedCatalog(['mcp__files__read']);
    ctx.pendingPostCompactDeltaAttachments = [catalog];
    const external = lazyContext(() => ['mcp__files__read']);

    const first = await getAttachmentMessages(
      'hello',
      ctx,
      [],
      null,
      { skipSkillDiscovery: true },
      external,
    );
    expect(lazyReminders(first).map((m) => m.attachment)).toEqual([catalog]);
    expect(ctx.pendingPostCompactDeltaAttachments).toBeNull();

    const second = await getAttachmentMessages(
      'hello again',
      ctx,
      [],
      null,
      { skipSkillDiscovery: true },
      external,
    );
    expect(lazyReminders(second)).toEqual([]);
  });

  // 【補足】ツール継続（input === null）のパスでも保留分が 1 回だけ出され、次は出ないこと。
  it('drains once on the tool continuation pass', async () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    const catalog = queuedCatalog(['mcp__files__read']);
    ctx.pendingPostCompactDeltaAttachments = [catalog];

    const continuation = await getAttachmentMessages(null, ctx, [], null, {
      skipSkillDiscovery: true,
    });
    expect(lazyReminders(continuation).map((m) => m.attachment)).toEqual([
      catalog,
    ]);

    const next = await getAttachmentMessages(null, ctx, [], null, {
      skipSkillDiscovery: true,
    });
    expect(lazyReminders(next)).toEqual([]);
  });

  // 【補足】保留中のカタログ（基準となる一覧）が先、新たに増えたツール（mcp__files__write）の
  // 差分告知が後という順序になること。順序が逆だと LLM が差分を基準より前に読んでしまい
  // 「何に対する差分か」が分からなくなる。
  it('puts the queued baseline ahead of fresh deltas', async () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    ctx.announcedLazyMcpTools.add('mcp__files__read');
    const catalog = queuedCatalog(['mcp__files__read']);
    ctx.pendingPostCompactDeltaAttachments = [catalog];

    const messages = await getAttachmentMessages(
      'hello',
      ctx,
      [],
      null,
      { skipSkillDiscovery: true },
      lazyContext(() => ['mcp__files__read', 'mcp__files__write']),
    );

    expect(lazyReminders(messages).map((m) => m.attachment)).toEqual([
      catalog,
      expect.objectContaining({
        isInitial: false,
        addedNames: ['mcp__files__write'],
      }),
    ]);
  });

  // 【補足】保留中の plan_mode リマインダー（planFilePath が空の古い情報）と、
  // 人間のターンで plan ジェネレーターが作る最新のリマインダーが重複せず、
  // 最新の方（正しい計画ファイルパス付き）1 件だけになることを確認する。
  it('lets the human-turn plan generator replace a queued plan_mode reminder', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-deferred-plan-'));
    try {
      const ctx = createAttachmentContext(tempDir, 'session');
      ctx.pendingPostCompactDeltaAttachments = [
        new PlanModeAttachment({
          type: 'plan_mode',
          reminderType: 'full',
          isActive: true,
          planFilePath: '',
          planExists: false,
        }),
      ];
      const planStateManager = {
        get isActive() {
          return true;
        },
        getPlanFilePath: () => path.join(tempDir, 'plan.md'),
        consumeReentryFlag: () => false,
        consumeExitAttachmentFlag: () => false,
        incrementTurnsSincePlanExit: () => {},
        shouldSendVerifyReminder: () => false,
      } as unknown as PlanStateManager;

      const messages = await getAttachmentMessages(
        'keep planning',
        ctx,
        [],
        null,
        { skipSkillDiscovery: true },
        { plansDir: tempDir, sessionId: 'session' },
        planStateManager,
      );

      const planReminders = messages.filter(
        (m) => m.type === 'attachment' && m.attachment.type === 'plan_mode',
      );
      expect(planReminders).toHaveLength(1);
      expect(planReminders[0]?.attachment).toMatchObject({
        planFilePath: path.join(tempDir, 'plan.md'),
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// 【補足】ターン実行中にユーザーが追加入力（キュー済みコマンド = queued command）し、
// その中に貼り付け画像があるケース。画像は
//   1. maybeResizeAndDownsampleImageBuffer で縮小し
//   2. 内部プロバイダーなら ImagePrepare フックでアップロードして URL 参照にする
// のが基本で、失敗時は画像の代わりに「[Image #N could not be processed: ...]」という
// テキスト注記に縮退する。どの経路でも生の base64 を LLM に送らない（トークン浪費・
// サイズ超過を避ける）ことが一貫して検証されている。
// （プロンプトの中国語 '这是什么图' は「これは何の画像？」の意で、テキストが保持されるかの目印。）
describe('queued command pasted images', () => {
  const rawBase64 = Buffer.from('raw pasted png bytes').toString('base64');
  const resizedBytes = Buffer.from('resized png bytes');

  // 【補足】クリップボードから貼り付けた PNG 画像 1 枚（pastedContents の id 0）を持つ
  // キュー済みコマンドを作る。
  function queuedImageCommand(): QueuedCommand {
    return {
      prompt: '这是什么图',
      commandMode: 'prompt',
      pastedContents: {
        0: {
          id: 0,
          type: 'image',
          content: rawBase64,
          mediaType: 'image/png',
          filename: 'clipboard.png',
        },
      },
    };
  }

  async function collectQueuedAttachment(
    command: QueuedCommand,
    withImageHook?: boolean,
    signal?: AbortSignal,
  ) {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-queued-image-'));
    try {
      const messages = await getAttachmentMessages(
        null,
        createAttachmentContext(tempDir),
        [command],
        [],
        {
          isMainThread: true,
          imagePreparation: { config: imageConfig(withImageHook ?? true) },
          ...(signal ? { signal } : {}),
        },
      );
      const queued = messages.find(
        (msg) => msg.attachment.type === 'queued_command',
      );
      expect(queued).toBeDefined();
      return queued!.attachment as { type: 'queued_command'; prompt: unknown };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  // 【補足】ホスト（UI 側）が中継した「ユーザーの判断」（承認など、isUserDecision: true）が
  // queued_command 添付にそのまま引き継がれ、普通のメタ入力には付かないこと。
  it('carries a host-relayed user decision onto the queued attachment', async () => {
    const decided = await collectQueuedAttachment({
      prompt: 'The user approved: rm build',
      commandMode: 'prompt',
      isMeta: true,
      isUserDecision: true,
    });
    const plain = await collectQueuedAttachment({
      prompt: 'Continue.',
      commandMode: 'prompt',
      isMeta: true,
    });
    expect(decided).toMatchObject({ isMeta: true, isUserDecision: true });
    expect(plain).not.toHaveProperty('isUserDecision');
  });

  // 【補足】正常系: 縮小 → アップロードが各 1 回行われ、プロンプトは
  // 「テキスト + URL 参照の画像」になり、元の base64 が含まれないこと。
  it('resizes and uploads a mid-turn queued image instead of inlining base64', async () => {
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: resizedBytes,
      mediaType: 'png',
    });
    vi.mocked(prepareImage).mockResolvedValue({
      type: 'image',
      source: { type: 'url', url: 'https://images.example.test/uploaded.png' },
    });

    const attachment = await collectQueuedAttachment(queuedImageCommand());

    expect(maybeResizeAndDownsampleImageBuffer).toHaveBeenCalledOnce();
    expect(prepareImage).toHaveBeenCalledOnce();
    expect(attachment.prompt).toEqual([
      { type: 'text', text: '这是什么图' },
      {
        type: 'image',
        source: { type: 'url', url: 'https://images.example.test/uploaded.png' },
      },
    ]);
    expect(JSON.stringify(attachment.prompt)).not.toContain(rawBase64);
  });

  // 【補足】アップロードが無効（カスタムプロバイダー、imageConfig(false)）なら、
  // アップロードは呼ばれず、縮小「後」の画像を base64 でインライン送信すること。
  it('keeps the image inline when uploads are disabled for custom providers', async () => {
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: resizedBytes,
      mediaType: 'png',
    });

    const attachment = await collectQueuedAttachment(
      queuedImageCommand(),
      false,
    );

    expect(prepareImage).not.toHaveBeenCalled();
    expect(attachment.prompt).toEqual([
      { type: 'text', text: '这是什么图' },
      {
        type: 'image',
        source: {
          type: 'base64',
          mediaType: 'image/png',
          data: resizedBytes.toString('base64'),
        },
      },
    ]);
  });

  // 【補足】縮小処理が ImageResizeError で失敗したら、アップロードは行わず
  // テキスト注記に置き換えること（ターン自体は失敗させない）。
  it('degrades an unprocessable queued image to a text note', async () => {
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockRejectedValue(
      new ImageResizeError('unsupported image payload'),
    );

    const attachment = await collectQueuedAttachment(queuedImageCommand());

    expect(prepareImage).not.toHaveBeenCalled();
    expect(attachment.prompt).toEqual([
      { type: 'text', text: '这是什么图' },
      {
        type: 'text',
        text: '[Image #0 could not be processed: unsupported image payload]',
      },
    ]);
    expect(JSON.stringify(attachment.prompt)).not.toContain(rawBase64);
  });

  // 【補足】偽タイマーで時間を進めて検証する。通常の添付ジェネレーターには 10 秒の
  // タイムアウトがあるが、キュー済みコマンドはユーザー入力そのものなので対象外。
  // 15 秒かかるアップロードでも 10 秒時点ではまだ未確定（settled === false）で、
  // 15 秒経過後に URL 付きで確定することを確認する（途中で捨てるとユーザー入力が消えるため）。
  it('waits for queued image upload beyond the optional attachment timeout', async () => {
    vi.useFakeTimers();
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: resizedBytes,
      mediaType: 'png',
    });
    vi.mocked(prepareImage).mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () =>
              resolve({
                type: 'image',
                source: {
                  type: 'url',
                  url: 'https://images.example.test/slow-upload.png',
                },
              }),
            15_000,
          );
        }),
    );

    let settled = false;
    const collecting = collectQueuedAttachment(queuedImageCommand()).then(
      (attachment) => {
        settled = true;
        return attachment;
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    const attachment = await collecting;
    expect(attachment.prompt).toEqual([
      { type: 'text', text: '这是什么图' },
      {
        type: 'image',
        source: {
          type: 'url',
          url: 'https://images.example.test/slow-upload.png',
        },
      },
    ]);
  });

  // 【補足】アップロードが中断シグナル（AbortSignal）を受けるまで永遠に終わらない場合でも、
  // 画像処理全体の上限（30 秒まで進めて確認）で打ち切られ、テキストは保持され、
  // 画像はテキスト注記に縮退すること。base64 は残らない。
  it('preserves queued text when overall image processing times out', async () => {
    vi.useFakeTimers();
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: resizedBytes,
      mediaType: 'png',
    });
    vi.mocked(prepareImage).mockImplementation(
      (block, options) =>
        new Promise((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(block), {
            once: true,
          });
        }),
    );

    const collecting = collectQueuedAttachment(queuedImageCommand());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    const attachment = await collecting;

    expect(attachment.prompt).toEqual([
      { type: 'text', text: '这是什么图' },
      {
        type: 'text',
        text: expect.stringContaining('[Image #0 could not be processed:'),
      },
    ]);
    expect(JSON.stringify(attachment.prompt)).not.toContain(rawBase64);
  });

  // 【補足】親（ターン全体）の中断はユーザーによるキャンセルなので、画像の失敗として
  // 注記に縮退させて握りつぶすのではなく、例外として呼び出し元へ伝播させること。
  // uploadStarted の Promise で「アップロード開始」を待ってから abort するのは、
  // 確実に処理の途中で中断を起こすため。
  it('propagates parent cancellation instead of consuming it as image degradation', async () => {
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: resizedBytes,
      mediaType: 'png',
    });
    let markUploadStarted!: () => void;
    const uploadStarted = new Promise<void>((resolve) => {
      markUploadStarted = resolve;
    });
    vi.mocked(prepareImage).mockImplementation(
      (block, options) =>
        new Promise((resolve) => {
          markUploadStarted();
          options?.signal?.addEventListener('abort', () => resolve(block), {
            once: true,
          });
        }),
    );
    const controller = new AbortController();

    const collecting = collectQueuedAttachment(
      queuedImageCommand(),
      undefined,
      controller.signal,
    );
    await uploadStarted;
    controller.abort(new Error('cancel queued image processing'));

    await expect(collecting).rejects.toThrow('cancel queued image processing');
  });

  // 【補足】内部プロバイダーでアップロードが URL を返さず元の base64 ブロックのまま戻った場合
  // （フォールバック）、base64 を送らずにテキスト注記へ縮退すること。
  // imageConfig 内の failureMode === 'throw' の分岐がこの経路を作っている。
  it('degrades an internal-provider upload fallback instead of emitting base64', async () => {
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: resizedBytes,
      mediaType: 'png',
    });
    vi.mocked(prepareImage).mockImplementation(async (block) => block);

    const attachment = await collectQueuedAttachment(queuedImageCommand());

    expect(prepareImage).toHaveBeenCalledOnce();
    expect(attachment.prompt).toEqual([
      { type: 'text', text: '这是什么图' },
      {
        type: 'text',
        text: '[Image #0 could not be processed: image upload did not return a URL]',
      },
    ]);
    expect(JSON.stringify(attachment.prompt)).not.toContain(rawBase64);
  });

  // 【補足】画像 2 枚のうち、ファイルパス参照（sourcePath）で遅延読み込みする 1 枚目が
  // 存在しないファイルで読めなくても、その 1 枚だけが注記になり、2 枚目は正常に
  // アップロードされること（失敗の影響が他の画像に波及しない）。
  it('isolates a deferred-image read failure from other queued images', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-missing-image-'));
    try {
      vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
        buffer: resizedBytes,
        mediaType: 'png',
      });
      vi.mocked(prepareImage).mockResolvedValue({
        type: 'image',
        source: { type: 'url', url: 'https://images.example.test/valid.png' },
      });
      const command = queuedImageCommand();
      command.pastedContents = {
        0: {
          id: 0,
          type: 'image',
          content: '',
          mediaType: 'image/png',
          sourcePath: path.join(tempDir, 'missing.png'),
          preparationId: 'missing-image-preparation',
        },
        1: {
          id: 1,
          type: 'image',
          content: rawBase64,
          mediaType: 'image/png',
          filename: 'valid.png',
        },
      };

      const attachment = await collectQueuedAttachment(command);

      expect(maybeResizeAndDownsampleImageBuffer).toHaveBeenCalledOnce();
      expect(prepareImage).toHaveBeenCalledOnce();
      expect(attachment.prompt).toEqual([
        { type: 'text', text: '这是什么图' },
        {
          type: 'text',
          text: expect.stringContaining(
            '[Image #0 could not be processed: Unable to read pasted image',
          ),
        },
        {
          type: 'image',
          source: { type: 'url', url: 'https://images.example.test/valid.png' },
        },
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// 【補足】SDK（ブリッジ経由: origin.kind === 'bridge'）から、プロンプト自体が
// コンテンツブロック配列（画像 + テキスト）として届いた場合の同様の処理を検証する。
// （中国語 '分析这张图片' は「この画像を分析して」の意。）
describe('queued command SDK images', () => {
  const rawBase64 = Buffer.from('raw SDK png bytes').toString('base64');
  const resizedBytes = Buffer.from('resized SDK png bytes');

  // 【補足】base64 画像ブロックとテキストブロックからなる SDK 形式のキュー済みコマンド。
  function queuedSdkImageCommand(): QueuedCommand {
    return {
      prompt: [
        {
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: rawBase64,
          },
        },
        { type: 'text', text: '分析这张图片' },
      ],
      commandMode: 'prompt',
      origin: { kind: 'bridge' },
    };
  }

  async function collectQueuedAttachment(
    command: QueuedCommand,
    withImageHook?: boolean,
  ) {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-queued-sdk-image-'));
    try {
      const messages = await getAttachmentMessages(
        null,
        createAttachmentContext(tempDir),
        [command],
        [],
        {
          isMainThread: true,
          imagePreparation: { config: imageConfig(withImageHook ?? true) },
        },
      );
      const queued = messages.find(
        (msg) => msg.attachment.type === 'queued_command',
      );
      expect(queued).toBeDefined();
      return queued!.attachment as { type: 'queued_command'; prompt: unknown };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  // 【補足】インライン画像も縮小・アップロードされ、ブロックの順序（画像 → テキスト）は保たれること。
  it('resizes and uploads an inline SDK image queued during an active turn', async () => {
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: resizedBytes,
      mediaType: 'png',
    });
    vi.mocked(prepareImage).mockResolvedValue({
      type: 'image',
      source: { type: 'url', url: 'https://images.example.test/sdk.png' },
    });

    const attachment = await collectQueuedAttachment(queuedSdkImageCommand());

    expect(maybeResizeAndDownsampleImageBuffer).toHaveBeenCalledOnce();
    expect(prepareImage).toHaveBeenCalledOnce();
    expect(attachment.prompt).toEqual([
      {
        type: 'image',
        source: { type: 'url', url: 'https://images.example.test/sdk.png' },
      },
      { type: 'text', text: '分析这张图片' },
    ]);
    expect(JSON.stringify(attachment.prompt)).not.toContain(rawBase64);
  });

  // 【補足】カスタムプロバイダーではアップロードせず、縮小後の base64 で送ること。
  it('keeps a resized SDK image inline for Custom Providers', async () => {
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: resizedBytes,
      mediaType: 'png',
    });

    const attachment = await collectQueuedAttachment(
      queuedSdkImageCommand(),
      false,
    );

    expect(prepareImage).not.toHaveBeenCalled();
    expect(attachment.prompt).toEqual([
      {
        type: 'image',
        source: {
          type: 'base64',
          mediaType: 'image/png',
          data: resizedBytes.toString('base64'),
        },
      },
      { type: 'text', text: '分析这张图片' },
    ]);
  });

  // 【補足】URL が得られなかった場合は注記に置き換えること。SDK 画像の番号は
  // 1 始まり（Image #1）になっている点が貼り付け画像（#0）と異なる。
  it('replaces an SDK image when the internal upload falls back to base64', async () => {
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: resizedBytes,
      mediaType: 'png',
    });
    vi.mocked(prepareImage).mockImplementation(async (block) => block);

    const attachment = await collectQueuedAttachment(queuedSdkImageCommand());

    expect(attachment.prompt).toEqual([
      {
        type: 'text',
        text: '[Image #1 could not be processed: image upload did not return a URL]',
      },
      { type: 'text', text: '分析这张图片' },
    ]);
    expect(JSON.stringify(attachment.prompt)).not.toContain(rawBase64);
  });
});
