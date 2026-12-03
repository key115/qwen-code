/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: runSideQuestion()（core/side-question.ts、/btw コマンドの「サイド質問」実行）の単体テスト。
// サイド質問はメインエージェントの作業を止めずに、親の会話文脈を借りて 1 問だけ答える軽量な問い合わせ。
// 実際のモデル呼び出しを担う query()（core/agent-loop.ts）はモックし、runSideQuestion が query に
// どんなオプション（プロンプト・履歴・モデル選択・キャッシュ関連の設定）を渡すか、
// 戻ってきたイベントからどんな回答テキストを組み立てるかを検証する。
import { withSessionSelection } from '../test-utils/request-model.js';


import { testRequestConfig } from '../test-utils/model-resolution.js';
import type { Config } from '../config/config.js';
import { testModelResolution } from '../test-utils/model-resolution.js';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from './agent-loop.js';
import {
  runSideQuestion,
  SIDE_QUESTION_SYSTEM_REMINDER,
} from './side-question.js';
import { wrapWithParentToolSchemas } from '../agents/fork-subagent.js';

// 【補足】query() のモック。中身が空のアシスタントメッセージを 1 件 yield し、正常終了（end_turn）の
// 終了情報（Terminal）を return する非同期ジェネレーターを返す。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に適用される（Mockito の静的モックに近い）。
vi.mock('./agent-loop.js', () => ({
  query: vi.fn(() =>
    (async function* () {
      yield {
        type: 'assistant' as const,
        message: { content: [] },
      };
      return {
        reason: 'end_turn',
        numTurns: 1,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        durationMs: 1,
      };
    })(),
  ),
}));

// 【補足】サイド質問用の Config を作るヘルパー。セッションのモデルは 'session-model'。
// withSessionSelection でマネージャーをセッション選択付きに包み、その select を spy して
// 「runSideQuestion 自身がモデルを選択しない（選択は query 側に任せる）」ことを確認できるようにする。
function sideQuestionConfig(getModelPolicy?: Config['getModelPolicy']): Config {
  const manager = {
    listModels: async () => [],
    getModel: async (key: string) => testModelResolution(key).model,
    select: vi.fn(),
  };
  const config = {
    ...testRequestConfig(),
    getModel: () => 'session-model',
    getSessionId: () => 'side-question-test',
    getModelPolicy,
    getModelProviderManager: () => manager,
    getToolExecutor: () => undefined,
  } as unknown as Config;
  const scoped = withSessionSelection(manager, config);
  vi.spyOn(scoped, 'select');
  config.getModelProviderManager = () => scoped as unknown as ReturnType<Config['getModelProviderManager']>;
  return config;
}

// 【補足】親エージェントのツール定義（tool schema）をサイド質問用に包む関数のモック。
// 呼び出し引数だけを検証したいので、戻り値は空オブジェクトにしている。
vi.mock('../agents/fork-subagent.js', () => ({
  wrapWithParentToolSchemas: vi.fn(() => ({})),
}));

describe('runSideQuestion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  // 【補足】リクエストの customContext（ホストが付ける任意の文脈情報）がそのまま query に渡ることを確認する。
  it('forwards the request customContext to the side-question query', async () => {
    const customContext = Object.freeze({ tenant: 'alpha' });
    await runSideQuestion({
      sessionId: 'side-question-test',
      config: sideQuestionConfig(),
      question: 'What changed?',
      customContext,
    });

    expect(vi.mocked(query).mock.calls[0]?.[0].customContext).toEqual(
      customContext,
    );
  });

  // 【補足】runSideQuestion はモデル選択を行わず、query に任せることを確認する。
  // セッション既定のモデル（modelOverride）や事前選択結果（modelResolution / parentSelection）を渡さず、
  // マネージャーの select も呼ばない。結果は実際のモデル応答なので synthetic=false。
  it('leaves selection to query without forwarding session defaults or a preselected result', async () => {
    const config = sideQuestionConfig();
    const result = await runSideQuestion({
      sessionId: 'side-question-test',
      config,
      question: 'What changed?',
    });
    const options = vi.mocked(query).mock.calls[0]![0];
    expect(options).not.toHaveProperty('modelOverride');
    expect(options).not.toHaveProperty('modelResolution');
    expect(options.compactSelection).toBeUndefined();
    expect(options.parentSelection).toBeUndefined();
    expect(config.getModelProviderManager().select).not.toHaveBeenCalled();
    expect(result.synthetic).toBe(false);
  });

  // 【補足】モデル用途 'side_question' と作業ディレクトリ（workdirs）が query に渡ることを確認する。
  // workdirs はモデル選択ポリシー（SDK ホスト）に渡され、用途に応じたモデル決定に使われる。
  it('forwards the side-question purpose and workspace directories', async () => {
    const config = sideQuestionConfig();
    const workdirs = ['/repo-a', '/repo-b'];
    const workspaceContext = config.getWorkspaceContext();
    vi.spyOn(workspaceContext, 'getDirectories').mockReturnValue(workdirs);
    vi.spyOn(config, 'getWorkspaceContext').mockReturnValue(workspaceContext);
    await runSideQuestion({
      sessionId: 'side-question-test',
      config,
      question: 'What changed?',
    });
    const options = vi.mocked(query).mock.calls[0]![0];
    expect(options.modelPurpose).toBe('side_question');
    expect(options.workdirs).toBe(workdirs);
  });

  // 【補足】キャッシュ安全な親リクエストのスナップショット（cacheSafeQuerySnapshot）を「ひとまとまり」で再現することを確認する。
  // 目的はプロンプトキャッシュの再利用: 親と同じシステムプロンプト・ツール定義・会話の先頭部分・モデル設定を
  // 送れば、プロバイダー側のキャッシュがヒットして安く速く答えられる。
  // そのため、同時に渡した古い（stale）systemPrompt / parentToolSchemas / messages は無視され、
  // スナップショット側の値だけが使われる。過去のサイド質問履歴は親の会話の後ろに追加される。
  // また、ツールは使わせず（toolChoice: 'none'、maxTurns: 1）、キャッシュ書き込みもしない（skipCacheWrite）。
  it('replays the cache-safe parent request as one unit', async () => {
    const systemPrompt = [
      { type: 'text' as const, text: 'exact parent system prompt' },
    ];
    const toolSchemas = [
      {
        name: 'Write',
        description: 'Recovery-aware parent Write schema',
        parameters: { type: 'object' },
      },
    ];
    const forkContextMessages = [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'Parent question' }],
      },
      {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'Parent answer' }],
      },
    ];
    const modelResolution = testModelResolution('resolved-parent-model', {
      reasoningEffort: 'high',
      contextWindow: 200_000,
      config: {
        context: { contextWindow: 200_000, maxOutputTokens: 8192 },
        reasoning: { thinking: { type: 'enabled', budgetTokens: 4096 } },
        sampling: { temperature: 0.2 },
      },
    });

    const config = sideQuestionConfig();
    await runSideQuestion({
      sessionId: 'side-question-test',
      config,
      question: 'What changed?',
      cacheSafeQuerySnapshot: {
        modelResolution,
        systemPrompt,
        forkContextMessages,
        model: 'resolved-parent-model',
        toolSchemas,
        maxOutputTokens: 8192,
        thinkingBudget: 4096,
        reasoningEffort: 'high',
        generation: { temperature: 0.2 },
        contextWindow: 200_000,
      },
      systemPrompt: [{ type: 'text', text: 'stale system prompt' }],
      parentToolSchemas: [
        {
          name: 'Write',
          description: 'Stale raw Write schema',
          parameters: {},
        },
      ],
      messages: [
        {
          type: 'user',
          uuid: 'stale-runtime-message',
          timestamp: '2026-09-14T00:00:00.000Z',
          message: { role: 'user', content: 'Stale runtime history' },
        },
      ],
      history: [
        {
          question: 'Earlier side question',
          response: 'Earlier side answer',
        },
      ],
    });

    expect(wrapWithParentToolSchemas).toHaveBeenCalledWith(toolSchemas, config);
    const options = vi.mocked(query).mock.calls[0]?.[0];
    expect(options).toMatchObject({
      modelPurpose: 'side_question',
      querySource: 'side_question',
      systemPrompt,
      maxTurns: 1,
      toolChoice: 'none',
      skipCacheWrite: true,
      parentSelection: modelResolution,
    });
    expect(options?.messages).toBeUndefined();
    expect(options?.preProjectedMessages).toEqual([
      ...forkContextMessages,
      {
        role: 'user',
        content: [{ type: 'text', text: 'Earlier side question' }],
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Earlier side answer' }],
      },
    ]);
    expect(options?.parentSelection).toBe(modelResolution);
    expect(options).not.toHaveProperty('modelResolution');
    expect(options?.compactSelection).toBeUndefined();
    expect(options).not.toHaveProperty('modelOverride');
    expect(options).not.toHaveProperty('modelSelection');
  });

  // 【補足】親のシステムプロンプトのブロック配列を連結（平坦化）せず、同じ参照のまま渡すことを確認する。
  // ブロック単位の構造が変わるとキャッシュの一致判定が崩れるため。
  it('forwards the parent system prompt blocks without flattening them', async () => {
    const systemPrompt = [
      { type: 'text' as const, text: 'stable' },
      { type: 'text' as const, text: 'dynamic' },
    ];

    await runSideQuestion({
      sessionId: 'side-question-test',
      config: sideQuestionConfig(),
      question: 'What changed?',
      systemPrompt,
    });

    expect(vi.mocked(query).mock.calls[0]?.[0].systemPrompt).toBe(systemPrompt);
  });

  // 【補足】過去のサイド質問の履歴が、メインの会話の後ろに user/assistant の組として追加されることを確認する。
  // フォールバックモデルの注意書き（fallback_notice）は回答本文の後に空行を挟んで付く。
  it('appends side-question history after the main conversation', async () => {
    const mainConversation = {
      type: 'user' as const,
      uuid: 'main-user',
      timestamp: '2026-08-15T00:00:00.000Z',
      message: { role: 'user' as const, content: 'Implement the cache.' },
    };

    await runSideQuestion({
      sessionId: 'side-question-test',
      config: sideQuestionConfig(),
      question: 'Where is it implemented?',
      messages: [mainConversation],
      history: [
        {
          question: 'What are we implementing?',
          response: 'A session cache.',
          fallback_notice: 'A fallback model produced this response.',
        },
      ],
    });

    const options = vi.mocked(query).mock.calls[0]?.[0];
    expect(options?.messages?.[0]).toBe(mainConversation);
    expect(options?.messages?.[1]).toMatchObject({
      type: 'user',
      message: { role: 'user', content: 'What are we implementing?' },
    });
    expect(options?.messages?.[2]).toMatchObject({
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'session-model',
        content: [
          {
            type: 'text',
            text: 'A session cache.\n\nA fallback model produced this response.',
          },
        ],
      },
    });
  });

  // 【補足】質問文の前にサイド質問用のシステムリマインダーが付くことと、リマインダーに
  // 「作業が中断されたかのように言わない」「メインエージェントは中断されていない」旨の指示が含まれることを確認する。
  it('wraps the question in the side-question reminder', async () => {
    await runSideQuestion({
      sessionId: 'side-question-test',
      config: sideQuestionConfig(),
      question: 'What changed?',
    });

    const options = vi.mocked(query).mock.calls[0]?.[0];
    expect(options?.prompt).toBe(
      `${SIDE_QUESTION_SYSTEM_REMINDER}\n\nWhat changed?`,
    );
    expect(SIDE_QUESTION_SYSTEM_REMINDER).toContain('NEVER say things like');
    expect(SIDE_QUESTION_SYSTEM_REMINDER).toContain(
      'The main agent is NOT interrupted',
    );
  });

  // 【補足】アシスタント応答の複数のテキストブロックが空行（\n\n）で連結されることを確認する。
  it('joins assistant text blocks with blank lines', async () => {
    vi.mocked(query).mockImplementationOnce(
      () =>
        queryYielding([
          assistant([
            { type: 'text', text: 'First part.' },
            { type: 'text', text: 'Second part.' },
          ]),
        ]) as never,
    );

    const result = await runSideQuestion({
      sessionId: 'side-question-test',
      config: sideQuestionConfig(),
      question: 'Explain',
    });

    expect(result).toMatchObject({
      textContent: 'First part.\n\nSecond part.',
      synthetic: false,
    });
  });

  // 【補足】API エラーのメッセージ（isApiErrorMessage）が届いた場合、途中までの回答テキストに追記せず、
  // '(API error: ...)' だけを表示することを確認する。モデル本来の回答ではないので synthetic=true。
  it('shows an API error alone instead of appending it to partial text', async () => {
    vi.mocked(query).mockImplementationOnce(
      () =>
        queryYielding(
          [
            assistant([{ type: 'text', text: 'Partial answer' }]),
            {
              ...assistant([
                { type: 'text', text: 'Rate limited by provider' },
              ]),
              isApiErrorMessage: true,
            },
          ],
          { reason: 'error' },
        ) as never,
    );

    const result = await runSideQuestion({
      sessionId: 'side-question-test',
      config: sideQuestionConfig(),
      question: 'Explain',
    });

    expect(result).toMatchObject({
      textContent: '(API error: Rate limited by provider)',
      synthetic: true,
    });
  });

  // 【補足】アシスタントメッセージが 1 件も届かずエラー終了した場合、終了情報（Terminal）の error を
  // '(API error: ...)' 形式で回答にすることを確認する。
  it('falls back to the terminal error when no assistant message arrives', async () => {
    vi.mocked(query).mockImplementationOnce(
      () =>
        queryYielding([], {
          reason: 'error',
          error: new Error('socket hang up'),
        }) as never,
    );

    const result = await runSideQuestion({
      sessionId: 'side-question-test',
      config: sideQuestionConfig(),
      question: 'Explain',
    });

    expect(result).toMatchObject({
      textContent: '(API error: socket hang up)',
      synthetic: true,
    });
  });
});

// 【補足】以下はテスト用ヘルパー。assistant() はテキストブロックだけを持つアシスタントイベントを作る。
function assistant(content: Array<{ type: 'text'; text: string }>) {
  return { type: 'assistant' as const, message: { content } };
}

// 【補足】指定したイベントを順に yield し、最後に終了情報を return する query() の代役を作る。
// terminal で reason / error を上書きしてエラー終了を再現できる。
function queryYielding(
  events: unknown[],
  terminal: { reason?: string; error?: Error } = {},
) {
  return (async function* () {
    for (const event of events) {
      yield event;
    }
    return {
      reason: 'end_turn',
      numTurns: 1,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      durationMs: 1,
      ...terminal,
    };
  })();
}
