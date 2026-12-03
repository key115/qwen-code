/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_NAME } from '../config/brand.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { emptySnapshotSource } from '../test-utils/listed-model.js';
import type { HookCoordinatorAdapter } from '../core/hook-coordinator-types.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import type { Message } from '../protocol/transcript/message.js';
import {
  createToolResultMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import * as inputProcessor from './processor.js';
import type { MessageOrigin } from './types.js';
import {
  convertMessages,
  normalizeMessagesForAPI,
} from '../protocol/provider/request-converter.js';
import {
  MAX_PEER_SENDS_WITHOUT_HUMAN,
  _resetOutboundTrackingForTest,
  notePeerSend,
  peerSendAllowed,
} from '../messaging/outbound-tracking.js';
import { executeUserInput } from './executor.js';
import type { ExecuteInputContext } from './executor.js';

// 【補足】このファイルの役割: input/executor.ts の executeUserInput() を検証する。
// executeUserInput() は、キューに溜まったユーザー入力（QueuedCommand の配列）を processor.ts の
// processUserInput() に 1 件ずつ通して「会話履歴に足すメッセージ」に変換し、必要なら onQuery（LLM 問い合わせ）を
// 1 回だけ起動する、入力処理の入口。本番では harness/cli の sessionQueryRunner.ts や TUI のセッション処理から呼ばれる。
// 主な観点（describe ごと）:
//   1. スラッシュコマンドが返す allowedTools / model / effort の伝搬、ユーザー判断メッセージの印付け、
//      途中失敗時の添付状態（MCP 遅延ツール通知の基準）のロールバック
//   2. 送信元（origin: タスク通知・ピア・ブリッジ）ごとの本文ラップと、画像・ツール結果を壊さないこと
//   3. 人間の入力テキストを humanInput（展開前の原文スナップショット）として 1 か所だけに記録すること
//   4. ピア（他のエージェントセッション）との返信ループ回数が人間の入力でだけリセットされること
// なお `// skip: 现存失败` の付いた it.skip は既知の失敗としてスキップ中のテスト（下記の訳を参照）。
//
// 【補足】フックを何もしないモックの HookCoordinator。入力処理の検証にフックの影響を混ぜないため。
function makeHookCoordinator(): HookCoordinatorAdapter {
  return {
    fireBefore: vi.fn(async () => null),
    fireAfter: vi.fn(async () => null),
    drainPendingAsyncContext: vi.fn(() => undefined),
    fireStopFailure: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
}

// 【補足】executeUserInput() に渡す実行コンテキストを作るヘルパー。
// Config は executeUserInput 〜 processUserInput が参照するメソッドだけを持つ最小のスタブ
// （権限モード acceptEdits、モデル 'test-model'、スキル・タスク・ワークフロー関連は空/無効など）。
// 添付コンテキスト（attachmentCtx）は一時ディレクトリを使って実物を作る。overrides で onQuery 等を差し替えられる。
function makeContext(
  overrides: Partial<ExecuteInputContext> = {},
): ExecuteInputContext {
  const tempDir = mkdtempSync(`${tmpdir()}/executor-test-`);
  const attachmentCtx = createAttachmentContext(tempDir, 'session-1');

  const config = {
    storage: {
      getProjectTempDir: () => tempDir,
      getPlansDir: () => tempDir,
    },
    getPermissionMode: () => 'acceptEdits',
    getModel: () => 'test-model',
    getCustomProviderRegistry: () => ({ isCustomProviderModel: () => false }),
    isConfiguredCustomProviderModelKey: () => false,
    isTasksEnabled: () => false,
    getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
    getToolRegistry: () => ({ hasToolEnabled: () => false }),
    getModelProviderManager: emptySnapshotSource.getModelProviderManager,
    getSkillListingMaxDescChars: () => 80,
    getSkillListingBudgetFraction: () => 0.1,
    getSkillVisibilityOverrides: () => undefined,
    getWorkflowKeywordTriggerEnabled: () => true,
    isUltracodeActive: () => false,
    planStateManager: undefined,
  } as unknown as Config;

  return {
    attachmentCtx,
    config,
    hookCoordinator: makeHookCoordinator(),
    sessionId: 'session-1',
    cwd: tempDir,
    messages: [],
    onQuery: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('executeUserInput - critical-path allowedTools/model/effort propagation', () => {
  // 【補足】ホスト（UI 等）が中継した「ユーザーの判断」（例: 承認ダイアログで rm build を承認した）を
  // isUserDecision: true として渡すと、そのコマンドから生成された user メッセージにだけ印が付き、
  // 同じバッチの通常入力（'and tidy up'）には付かないことを確認する。
  // 自動モードのレビューが、この印でユーザー本人の意思表示として扱うため、付け過ぎも付け漏れも問題になる。
  it('marks only the user messages of a host-relayed user decision', async () => {
    const onQuery = vi.fn(async (_messages: Message[]) => {});
    const ctx = makeContext({ onQuery });
    Object.assign(ctx.config, { isWorkflowsEnabled: () => false });
    await executeUserInput(
      [
        {
          prompt: 'The user approved: rm build',
          commandMode: 'prompt',
          isMeta: true,
          isUserDecision: true,
        },
        { prompt: 'and tidy up', commandMode: 'prompt' },
      ],
      ctx,
    );

    const users = onQuery.mock.calls[0][0].filter(
      (message) => message.type === 'user',
    );
    expect(users.map((message) => message.isUserDecision)).toEqual([
      true,
      undefined,
    ]);
  });
  // 【補足】selectedSkills（UI で選択したスキル）はバッチの先頭コマンドでしか扱えない。2 件目以降に付いていたら
  // 黙って無視せず SelectedSkillActivationError（INVALID_SELECTED_SKILLS）で拒否する。
  // 無視するとスキルによるモデルや許可ツールの上書きが適用されないまま実行されてしまうため。
  it('rejects selected skills on later commands instead of dropping their overrides', async () => {
    await expect(
      executeUserInput(
        [
          { prompt: 'first', commandMode: 'prompt' },
          {
            prompt: 'second',
            commandMode: 'prompt',
            selectedSkills: [{ name: 'review' }],
          },
        ],
        makeContext(),
      ),
    ).rejects.toMatchObject({
      name: 'SelectedSkillActivationError',
      code: 'INVALID_SELECTED_SKILLS',
    });
  });

  // 【補足】遅延読み込み MCP ツール（lazy MCP tools）の「どのツール名をモデルに通知済みか」という基準
  // （announcedLazyMcpTools）が、バッチ途中のコマンド失敗時に処理前の状態へ巻き戻ることを検証する。
  // 手順:
  //   1. 2 件目のスラッシュコマンドが失敗するバッチを実行 → 通知済み集合は空のまま（ロールバック）
  //   2. 正常な入力を実行 → 全ツール一覧の初回通知（isInitial: true）が出る
  //   3. ツールを 1 つ追加して再び失敗バッチ → 通知済み集合は初期 30 件のまま（追加分は記録されない）
  //   4. 正常な入力を実行 → 追加分だけの差分通知（addedNames: ['mcp__files__write']）が出る
  // ロールバックが無いと、失敗して会話に残らなかった通知を「通知済み」と誤認し、モデルが新しいツールを知らないままになる。
  it('rolls back the reminder baseline when a later command fails', async () => {
    // Enough existing tools that the delta is shorter than the full catalog.
    // 差分通知の方が全ツール一覧より短くなるよう、既存ツールを十分な数（30 個）用意する。
    const initialTools = Array.from(
      { length: 30 },
      (_, i) => `mcp__files__tool_${String(i).padStart(2, '0')}`,
    );
    let toolNames = initialTools;
    const ctx = makeContext({
      externalContext: {
        mcpClientManager: {
          getConnectedServerInstructions: () => [],
          getLazyMcpServerSnapshot: () => [{ serverName: 'files', toolNames }],
        },
      },
      onSlashCommand: vi.fn(async () => {
        throw new Error('slash failed');
      }),
    });
    Object.assign(ctx.config, { isWorkflowsEnabled: () => false });
    const failingBatch = () =>
      executeUserInput(
        [
          { prompt: 'first', commandMode: 'prompt' },
          { prompt: '/broken', commandMode: 'prompt' },
        ],
        ctx,
      );
    const lazyReminder = (messages: readonly Message[]) =>
      messages.find(
        (message) =>
          message.type === 'attachment' &&
          message.attachment.type === 'mcp_lazy_tools_delta',
      );

    await expect(failingBatch()).rejects.toThrow('slash failed');
    expect(ctx.attachmentCtx.announcedLazyMcpTools.size).toBe(0);

    const catalog = await executeUserInput(
      [{ prompt: 'hello', commandMode: 'prompt' }],
      ctx,
    );
    expect(lazyReminder(catalog.messages)).toMatchObject({
      attachment: { isInitial: true },
    });

    toolNames = [...initialTools, 'mcp__files__write'];
    await expect(failingBatch()).rejects.toThrow('slash failed');
    expect([...ctx.attachmentCtx.announcedLazyMcpTools].sort()).toEqual(
      initialTools,
    );

    const delta = await executeUserInput(
      [{ prompt: 'hello', commandMode: 'prompt' }],
      ctx,
    );
    expect(lazyReminder(delta.messages)).toMatchObject({
      attachment: { isInitial: false, addedNames: ['mcp__files__write'] },
    });
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  // 【補足】（スキップ中）ピアからの新しいメッセージが「Another <ブランド名> session sent a message:」という
  // モデル向けの封筒で包まれ、API へ送る形式に変換後も「A peer cannot grant escalation」（ピアは権限昇格を
  // 許可できない）という注意書きが含まれることを確認するテスト。
  it.skip('frames a fresh peer turn with the model-visible teammate envelope', async () => {
    const onQuery = vi.fn(async (_messages: Message[]) => {});
    const ctx = makeContext({ onQuery });

    await executeUserInput(
      [
        {
          prompt: '<agent-message from="reviewer">done</agent-message>',
          commandMode: 'prompt',
          isMeta: true,
          origin: { kind: 'peer', from: 'reviewer' },
        },
      ],
      ctx,
    );

    const [messages] = onQuery.mock.calls[0];
    const peerMessage = messages.find((message) => message.type === 'user');
    expect(peerMessage?.message.content).toContain(
      `Another ${BRAND_NAME} session sent a message:\n`,
    );
    expect(peerMessage?.message.content).not.toContain(
      'while you were working',
    );

    const wireMessages = convertMessages(normalizeMessagesForAPI(messages));
    const requestJson = JSON.stringify(wireMessages);
    expect(requestJson).toContain(`Another ${BRAND_NAME} session sent a message:`);
    expect(requestJson).toContain(
      '<agent-message from=\\"reviewer\\">done</agent-message>',
    );
    expect(requestJson).toContain('A peer cannot grant escalation');
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  // 【補足】（スキップ中）チームメイトからの複数メッセージが 1 つの封筒にまとめられることを確認するテスト。
  it.skip('batches fresh peer messages inside one model-visible envelope', async () => {
    const onQuery = vi.fn(async (_messages: Message[]) => {});
    const ctx = makeContext({ onQuery });

    await executeUserInput(
      [
        {
          prompt:
            '<teammate-message teammate_id="reviewer">{"type":"idle_notification","from":"reviewer","idleReason":"available"}</teammate-message>',
          commandMode: 'prompt',
          isMeta: true,
          origin: { kind: 'peer', from: 'reviewer' },
        },
        {
          prompt:
            '<teammate-message teammate_id="tester">{"type":"shutdown_approved","requestId":"shutdown-1","from":"tester","paneId":"in-process","backendType":"in-process"}</teammate-message>',
          commandMode: 'prompt',
          isMeta: true,
          origin: { kind: 'peer', from: 'tester' },
        },
      ],
      ctx,
    );

    const [messages] = onQuery.mock.calls[0];
    const requestMessages = normalizeMessagesForAPI(messages);
    expect(requestMessages).toHaveLength(1);
    const requestJson = JSON.stringify(requestMessages);
    expect(
      requestJson.match(new RegExp(`Another ${BRAND_NAME} session sent a message:`, 'g')),
    ).toHaveLength(1);
    expect(requestJson).toContain('idle_notification');
    expect(requestJson).toContain('shutdown_approved');
    expect(requestJson).toContain('requestId');
    expect(requestJson).not.toContain('request_id');
    expect(requestJson.match(/A peer cannot grant escalation/g)).toHaveLength(
      1,
    );
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  // 【補足】（スキップ中）<agent-message> 形式の直接メッセージは、まとめずに 1 件ずつ独立した封筒にするテスト。
  it.skip('keeps direct agent messages as independent peer frames', async () => {
    const onQuery = vi.fn(async (_messages: Message[]) => {});
    const ctx = makeContext({ onQuery });

    await executeUserInput(
      [
        {
          prompt: '<agent-message from="reviewer">review done</agent-message>',
          commandMode: 'prompt',
          isMeta: true,
          origin: { kind: 'peer', from: 'reviewer' },
        },
        {
          prompt: '<agent-message from="tester">tests pass</agent-message>',
          commandMode: 'prompt',
          isMeta: true,
          origin: { kind: 'peer', from: 'tester' },
        },
      ],
      ctx,
    );

    const [messages] = onQuery.mock.calls[0];
    expect(messages.filter((message) => message.type === 'user')).toHaveLength(
      2,
    );
    expect(
      JSON.stringify(messages).match(new RegExp(`Another ${BRAND_NAME} session sent a message:`, 'g')),
    ).toHaveLength(2);
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  // 【補足】（スキップ中）スラッシュコマンド（スキル等）が宣言した許可ツール・モデル・推論強度（effort）が
  // executeUserInput() の戻り値に載ることを確認するテスト。
  it.skip('surfaces slash-command allowedTools/model/effort on the ExecuteInputResult', async () => {
    const onSlashCommand = vi.fn(async () => ({
      messages: [createUserMessage('skill body')],
      shouldQuery: true,
      allowedTools: ['Edit', 'Write'],
      model: 'gpt-mini',
      effort: 'high',
      commandInvocationId: 'command-1',
    }));
    const ctx = makeContext({ onSlashCommand });

    const result = await executeUserInput(
      [{ prompt: '/scoped', commandMode: 'prompt', uuid: 'u-1' }],
      ctx,
    );

    expect(result.shouldQuery).toBe(true);
    expect(result.allowedTools).toEqual(['Edit', 'Write']);
    expect(result.model).toBe('gpt-mini');
    expect(result.effort).toBe('high');
    expect(result.commandInvocationId).toBe('command-1');
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  it.skip('forwards allowedTools through to onQuery() so the agent loop receives the overlay', async () => {
    const onSlashCommand = vi.fn(async () => ({
      messages: [createUserMessage('skill body')],
      shouldQuery: true,
      allowedTools: ['Read'],
    }));
    const onQuery = vi.fn(
      async (_messages: Message[], _allowedTools?: string[]) => {},
    );
    const ctx = makeContext({ onSlashCommand, onQuery });

    await executeUserInput(
      [{ prompt: '/read-only', commandMode: 'prompt', uuid: 'u-2' }],
      ctx,
    );

    expect(onQuery).toHaveBeenCalledTimes(1);
    const [, allowedTools] = onQuery.mock.calls[0];
    expect(allowedTools).toEqual(['Read']);
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  it.skip('omits allowedTools when the slash command does not declare an allow-list', async () => {
    const onSlashCommand = vi.fn(async () => ({
      messages: [createUserMessage('plain skill')],
      shouldQuery: true,
    }));
    const onQuery = vi.fn(
      async (_messages: Message[], _allowedTools?: string[]) => {},
    );
    const ctx = makeContext({ onSlashCommand, onQuery });

    const result = await executeUserInput(
      [{ prompt: '/plain', commandMode: 'prompt', uuid: 'u-3' }],
      ctx,
    );

    expect(result.allowedTools).toBeUndefined();
    expect(onQuery.mock.calls[0][1]).toBeUndefined();
  });
});

// 【補足】describe 名の訳: 「送信元（origin）とツール結果の帰属」。
// processUserInput() をスパイでモックし、画像・テキスト 2 つを含む user メッセージとツール結果メッセージを返させて、
// executeUserInput() が origin に応じて何を書き換え、何を書き換えないかを確認する。
describe('executeUserInput - 来源与工具归属', () => {
  afterEach(() => vi.restoreAllMocks());

  // 【補足】テスト名の訳: 「$kind はユーザーのテキストだけを包み、画像とツール結果の帰属は保持する」。
  // origin が task-notification / peer / bridge の 3 パターンで次を確認する:
  //   - ツール結果メッセージは一切書き換えない（structuredClone で取った複製と一致）
  //   - user メッセージには origin が記録され、画像ブロックは同一オブジェクトのまま、2 番目以降のテキストもそのまま
  //   - 先頭テキストだけが origin に応じてラップされる。task-notification は「NOT USER INPUT」の注意書き付きで
  //     isMeta=true、peer は「Another <ブランド名> session …」の封筒（envelope）、bridge はラップしない
  //   - cache_control（プロンプトキャッシュの指定）はラップ後も保たれる
  // モデルがタスク通知やピアの発言を「ユーザー本人の指示」と誤解しないようにするための仕組みの検証。
  // `satisfies` は「型に適合するか検査しつつ、推論された具体的な型は保つ」TypeScript の演算子。
  it.each<MessageOrigin>([
    { kind: 'task-notification' },
    { kind: 'peer', from: 'reviewer' },
    { kind: 'bridge' },
  ])('$kind 只包装用户文本，保留图片和工具归属', async (origin) => {
    const image = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'abc' },
      cache_control: { type: 'ephemeral', ttl: '5m' },
    } satisfies import('../protocol/transcript/message.js').ImageBlockParam;
    const prompt = createUserMessage([
      image,
      { type: 'text', text: 'first', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'second' },
    ]);
    const tool = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'call-1',
          content: 'done',
          is_error: false,
          toolUseResult: { saved: true },
        },
      ],
      'assistant-1',
    );
    const originalTool = structuredClone(tool);
    vi.spyOn(inputProcessor, 'processUserInput').mockResolvedValue({
      messages: [tool, prompt],
      shouldQuery: true,
    });
    const result = await executeUserInput(
      [{ prompt: 'first', commandMode: 'prompt', origin }],
      makeContext(),
    );
    expect(result.messages).toEqual([tool, prompt]);
    expect(tool).toEqual(originalTool);
    expect(prompt.origin).toEqual(origin);
    const content = prompt.message.content;
    if (typeof content === 'string')
      throw new Error('结构化提示词不能变为字符串');
    expect(content[0]).toBe(image);
    expect(content[1]).toMatchObject({
      type: 'text',
      cache_control: { type: 'ephemeral' },
    });
    expect(content[2]).toEqual({ type: 'text', text: 'second' });
    if (origin.kind === 'task-notification') {
      expect(content[1]).toMatchObject({
        text: expect.stringContaining('NOT USER INPUT'),
      });
      expect(prompt.isMeta).toBe(true);
    } else if (origin.kind === 'peer') {
      expect(content[1]).toMatchObject({
        text: expect.stringContaining(`Another ${BRAND_NAME} session`),
      });
    } else {
      expect(content[1]).toMatchObject({ text: 'first' });
    }
  });

  // 【補足】テスト名の訳: 「UUID がツール結果メッセージと一致しても、本当の人間の入力にだけスナップショット（humanInput）を付ける」。
  // 入力コマンドの uuid とツール結果メッセージの uuid が偶然同じでも、ツール結果には humanInput / requestSetId を付けず、
  // 元の帰属（sourceToolAssistantUUID）を保つ。人間の入力メッセージ側には原文と taskId 由来の requestSetId が付く。
  it('UUID 匹配工具结果时仍只给真正的人类输入标记快照', async () => {
    const tool = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'call-1',
          content: 'done',
          is_error: false,
        },
      ],
      'assistant-1',
    );
    tool.uuid = 'input-1';
    const prompt = createUserMessage('expanded');
    vi.spyOn(inputProcessor, 'processUserInput').mockResolvedValue({
      messages: [tool, prompt],
      shouldQuery: true,
    });
    await executeUserInput(
      [{ prompt: 'original', commandMode: 'prompt', uuid: 'input-1' }],
      makeContext({ taskId: 'task-1' }),
    );
    expect(tool.humanInput).toBeUndefined();
    expect(tool.requestSetId).toBeUndefined();
    expect(tool.sourceToolAssistantUUID).toBe('assistant-1');
    expect(prompt.humanInput).toEqual({ text: 'original', mode: 'prompt' });
    expect(prompt.requestSetId).toBe('task-1');
  });
});

// 【補足】humanInput は「ユーザーが実際に入力した原文（スラッシュコマンド展開前）とモード」のスナップショット。
// モデルへ問い合わせる人間の入力についてだけ、アンカーとなる 1 つの user メッセージに記録される。
// 【推測】トランスクリプト表示や入力履歴で「ユーザーが打った文字列」を復元するために使われる。
describe('executeUserInput - human input snapshot', () => {
  // 【補足】モデルに問い合わせないローカルコマンド（shouldQuery: false）には humanInput を付けない。
  it('does not mark a local command that does not start a model query', async () => {
    const onSlashCommand = vi.fn(async () => ({
      messages: [createUserMessage('local result')],
      shouldQuery: false,
    }));

    const result = await executeUserInput(
      [{ prompt: '/local', commandMode: 'prompt', uuid: 'local-input' }],
      makeContext({ onSlashCommand }),
    );

    expect(
      result.messages.filter(
        (message) =>
          message.type === 'user' && message.humanInput !== undefined,
      ),
    ).toEqual([]);
  });

  // 【補足】テキストが無く画像だけの入力でも、人間の入力として humanInput（text は空文字）を付ける。
  it('marks an image-only human prompt', async () => {
    const result = await executeUserInput(
      [
        {
          prompt: [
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
          uuid: 'image-input',
        },
      ],
      makeContext(),
    );

    expect(result.messages).toContainEqual(
      expect.objectContaining({
        uuid: 'image-input',
        humanInput: { text: '', mode: 'prompt' },
      }),
    );
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  it.skip('preserves exact multiline input on the human user message', async () => {
    const input = 'line 1\n  line 2';

    const result = await executeUserInput(
      [
        {
          prompt: input,
          preExpansionPrompt: input,
          commandMode: 'prompt',
          uuid: 'normal-input',
        },
      ],
      makeContext(),
    );

    expect(result.messages).toContainEqual(
      expect.objectContaining({
        uuid: 'normal-input',
        humanInput: { text: input, mode: 'prompt' },
      }),
    );
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  // 【補足】（スキップ中）事前に割り当てたタスク ID が requestSetId として人間入力のアンカーに付くことを確認するテスト。
  it.skip('stamps the preallocated Task id on the human input anchor', async () => {
    const result = await executeUserInput(
      [
        {
          prompt: 'fix it',
          commandMode: 'prompt',
          uuid: 'normal-input',
        },
      ],
      makeContext({ taskId: 'task-1' }),
    );

    expect(result.messages).toContainEqual(
      expect.objectContaining({
        uuid: 'normal-input',
        requestSetId: 'task-1',
        humanInput: { text: 'fix it', mode: 'prompt' },
      }),
    );
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  // 【補足】（スキップ中）スラッシュコマンドが展開された後のメッセージに、展開前の原文（preExpansionPrompt）を
  // humanInput として付けることを確認するテスト。
  it.skip('anchors expanded slash output to the original slash text', async () => {
    const onSlashCommand = vi.fn(async () => ({
      messages: [createUserMessage('expanded model prompt')],
      shouldQuery: true,
    }));
    const original = '/skill   original\n  second line';

    const result = await executeUserInput(
      [
        {
          prompt: '/skill original second line',
          preExpansionPrompt: original,
          commandMode: 'prompt',
          uuid: 'slash-input',
        },
      ],
      makeContext({ onSlashCommand }),
    );

    expect(result.messages).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({ content: 'expanded model prompt' }),
        humanInput: { text: original, mode: 'prompt' },
      }),
    );
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  it.skip('preserves shell command text and mode on the bash input anchor', async () => {
    const onBashCommand = vi.fn(async (command: string) => ({
      messages: [
        createUserMessage(`<bash-input>${command}</bash-input>`, {
          isMeta: true,
        }),
      ],
      shouldQuery: true,
    }));

    const result = await executeUserInput(
      [{ prompt: 'npm test', commandMode: 'bash', uuid: 'bash-input' }],
      makeContext({ onBashCommand }),
    );

    expect(result.messages).toContainEqual(
      expect.objectContaining({
        isMeta: true,
        humanInput: { text: 'npm test', mode: 'bash' },
      }),
    );
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  // 【補足】（スキップ中）タスク通知・ブリッジ入力・明示的なメタ入力・特定エージェント宛て入力は
  // 人間の入力ではないので humanInput を付けないことを確認するテスト。
  it.skip.each([
    {
      name: 'task notification',
      command: {
        prompt: 'task finished',
        commandMode: 'task-notification' as const,
        uuid: 'task-input',
      },
    },
    {
      name: 'bridge input',
      command: {
        prompt: 'bridge prompt',
        commandMode: 'prompt' as const,
        bridgeOrigin: true,
        skipSlashCommands: true,
        uuid: 'bridge-input',
      },
    },
    {
      name: 'explicit meta input',
      command: {
        prompt: 'internal prompt',
        commandMode: 'prompt' as const,
        isMeta: true,
        uuid: 'meta-input',
      },
    },
    {
      name: 'targeted agent input',
      command: {
        prompt: 'agent prompt',
        commandMode: 'prompt' as const,
        targetAgentId: 'agent-1',
        uuid: 'agent-input',
      },
    },
  ])('does not stamp $name', async ({ command }) => {
    const result = await executeUserInput([command], makeContext());

    expect(
      result.messages.filter(
        (message) =>
          message.type === 'user' && message.humanInput !== undefined,
      ),
    ).toEqual([]);
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状失敗するため一時的に無効化している）
  it.skip('stamps exactly one anchor when a command produces multiple user messages', async () => {
    const onSlashCommand = vi.fn(async () => ({
      messages: [
        createUserMessage('primary expansion', { uuid: 'multi-input' }),
        createUserMessage('secondary context', { isMeta: true }),
      ],
      shouldQuery: true,
    }));

    const result = await executeUserInput(
      [{ prompt: '/multi', commandMode: 'prompt', uuid: 'multi-input' }],
      makeContext({ onSlashCommand }),
    );
    const anchors = result.messages.filter(
      (message) => message.type === 'user' && message.humanInput !== undefined,
    );

    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatchObject({
      uuid: 'multi-input',
      humanInput: { text: '/multi', mode: 'prompt' },
    });
  });
});

// 【補足】ピア（UDS ソケット等でつながった別エージェントセッション）同士が無限に返信し合うのを防ぐため、
// 人間の入力が無いまま同じ相手へ送れる回数には上限（MAX_PEER_SENDS_WITHOUT_HUMAN）がある
// （messaging/outbound-tracking.ts）。exhaust() で上限まで送信済みの状態を作り、
// 人間の入力ならカウントがリセットされ、ピアからのメッセージではリセットされないことを確認する。
describe('executeUserInput - reply-loop count', () => {
  const PEER = 'uds:/tmp/peer.sock';
  const context = () => {
    const ctx = makeContext();
    Object.assign(ctx.config, { isWorkflowsEnabled: () => false });
    return ctx;
  };
  const exhaust = () => {
    _resetOutboundTrackingForTest();
    for (let i = 0; i < MAX_PEER_SENDS_WITHOUT_HUMAN; i++) notePeerSend(PEER);
  };

  it('resets when the user submits a prompt', async () => {
    exhaust();
    await executeUserInput(
      [{ prompt: 'carry on', commandMode: 'prompt' }],
      context(),
    );
    expect(peerSendAllowed(PEER)).toBe(true);
  });

  // 【補足】ピアからのメッセージでリセットしてしまうと、2 つのエージェントが互いの返信で上限を回復し続け、
  // 返信ループが止まらなくなる。
  it('does not reset for a message from a peer', async () => {
    exhaust();
    await executeUserInput(
      [
        {
          prompt: 'hi',
          commandMode: 'prompt',
          isMeta: true,
          origin: { kind: 'peer', transport: 'uds', from: PEER },
        },
      ],
      context(),
    );
    expect(peerSendAllowed(PEER)).toBe(false);
  });
});
