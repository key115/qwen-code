/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { ModelProviderManager } from '../provider/impl/modelProviderManager.js';
import { onModelRequestScopeEnd } from '../model-request/request-scope.js';
import { businessInfoContext } from '../utils/sessionIdContext.js';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  extractConversationTitleText,
  SessionTitleService,
} from './sessionTitleService.js';

// 【補足】このファイルの役割: sessionTitleService.ts の SessionTitleService の単体テスト。
// SessionTitleService はセッション（会話）の内容から、一覧表示用の短いタイトルを LLM に生成させるサービス。
// CLI の /rename コマンド（packages/harness/cli/src/ui/commands/renameCommand.ts）や
// sessionTitleUtils.ts の自動タイトル付け、thread-manager の metaHandlers.ts から使われる。
// 処理の流れ:
// 1. 説明文（description）または会話履歴からタイトルの元になるテキストを抽出する。
// 2. ModelProviderManager.select({ purpose: 'title' }) で軽量モデル（lite）を選ぶ。
// 3. inference() で JSON（{ title: ... }）を生成させ、検証・整形して返す。
// 失敗時は既定で null を返して呼び出し側の動作を止めない（throwOnError: true の新しい呼び方では例外）。
// テスト名の一部は中国語のため、各 it の上に日本語で意味を書く。
//
// 【補足】共通の準備関数。generateJson は「モデルが返す JSON」を決めるモックで、既定は
// { title: 'Fix auth flow' }。select（モデル選択）と inference（推論実行）もモック化し、
// inference は思考ブロック（thinking）+ テキストブロックの応答を返す。思考ブロックが
// タイトルに混ざらないことも暗に検証している。
// `satisfies Pick<Config, ...>` は「Config のうちこの 2 メソッドを満たす形か」を型チェックしつつ、
// 変数の型自体はリテラルの具体的な型のまま保つ TypeScript の構文（Java にはない）。
function setup(
  generateJson = vi.fn().mockResolvedValue({ title: 'Fix auth flow' }),
) {
  const select = vi.fn(async (_input: unknown) => ({
    model: { key: 'lite', source: 'qwen-provider', limits: { maxOutputTokens: 4096 } },
    config: {
      reasoningEffortLevel: 'none',
    },
  }));
  const inference = vi.fn(async (request: unknown) => {
    const result = await generateJson(request);
    return {
      completed: Promise.resolve({
        blocks: [
          { type: 'thinking', text: 'private reasoning' },
          {
            type: 'text',
            text: typeof result === 'string' ? result : JSON.stringify(result),
          },
        ],
      }),
    };
  });
  const provider = { select, inference } as unknown as ModelProviderManager;
  const config = {
    getModelProviderManager: () => provider,
    getModel: () => 'auto',
  } satisfies Pick<Config, 'getModelProviderManager' | 'getModel'>;
  return {
    service: new SessionTitleService(config),
    select,
    inference,
    config,
  };
}

describe('sessionTitleService', () => {
  // 【補足】テスト名の意味: 「明示的な description があればその本文を優先して抽出し、会話履歴は混ぜない」。
  // <context> のような内部用ラッパーは除去されるが、本文中の <b> などは本文としてそのまま残る。
  it('显式 description 优先提取正文，不串入会话历史', async () => {
    const { service, inference } = setup();
    await service.generateTitle({
      sessionId: 'session',
      description: '<context>来源</context>\n为什么 <b>加粗</b> 不生效',
      messages: [createUserMessage('无关历史')],
    });
    expect(inference).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.objectContaining({ messages: expect.arrayContaining([
        { role: 'user', content: '为什么 <b>加粗</b> 不生效' },
      ]) }),
    }));
  });

  // 【補足】テスト名の意味: 「description が指定されていて抽出結果が空なら、会話履歴へフォールバックしない」。
  // system-reminder（内部用の注意書き）だけの説明文なら null を返し、推論も呼ばない。
  it('已选 description 提取为空时不回退到历史', async () => {
    const { service, inference } = setup();
    expect(await service.generateTitle({
      sessionId: 'session',
      description: '<system-reminder>内部提示</system-reminder>',
      messages: [createUserMessage('历史用户需求')],
    })).toBeNull();
    expect(inference).not.toHaveBeenCalled();
  });

  // 【補足】テスト名の意味: 「履歴からタイトル入力を作るとき、ラッパー内の実際の要望とアシスタントの返答を残す」。
  // <context> を除いた「修复登录（ログイン修正）」とアシスタントの「正在排查（調査中）」が改行で連結される。
  it('历史标题输入保留包装中的真实需求及助手回复', async () => {
    const { service, inference } = setup();
    const assistant = createAssistantMessage({
      messageId: 'assistant-title', model: 'test', stopReason: 'end_turn',
      blocks: [{ type: 'text', text: '正在排查' }],
    });
    await service.generateTitle({
      sessionId: 'session',
      messages: [createUserMessage('<context>来源</context>\n修复登录'), assistant],
    });
    expect(inference).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.objectContaining({ messages: expect.arrayContaining([
        { role: 'user', content: '修复登录\n正在排查' },
      ]) }),
    }));
  });

  // 【補足】テスト名の意味: 「タイトル生成は業務種別を固定しつつ、識別情報とルーティングを保持する（親の種別 %s、情報源 %s）」。
  // 課金・分析用の業務情報（businessInfo）を、引数で明示（explicit）した場合と、
  // AsyncLocalStorage の文脈（context）から得た場合の両方で検証する。
  // - business.type / sub_task は 'title_generation' に上書きされ、その他の項目は引き継ぐ。
  // - requestSetId は親ターンの ID とは別に新しく発行され、終了時に onModelRequestScopeEnd で通知される。
  // - 元の businessInfo オブジェクトは変更されない（コピーして使う）。
  // - タスクルーティングは 'agent_summary' 固定で、SDK のポリシーの taskId は policyTaskId として渡る。
  it.each([
    ['agent', 'explicit'],
    ['code_review', 'explicit'],
    ['agent', 'context'],
    ['code_review', 'context'],
  ])('标题固定业务类型并保留身份和路由：父类型 %s，来源 %s', async (type, source) => {
    const { service, inference } = setup();
    const businessInfo = {
      product: 'app', type, id: 'original-turn', model_key: 'ultimate',
      name: 'original', version: 'test', begin_at: 1, stage: 'init',
      sub_task: 'parent-subtask',
    };
    const ended: Array<{ sessionId: string; requestSetId?: string }> = [];
    const unsubscribe = onModelRequestScopeEnd(async (sessionId, requestSetId) => {
      ended.push({ sessionId, requestSetId });
    });
    try {
      await businessInfoContext.run(source === 'context' ? businessInfo : { ...businessInfo, type: 'context-other', id: 'context-other' }, () =>
        service.generateTitle({
          sessionId: 'session',
          description: '展示文字\n带附件',
          ...(source === 'explicit' ? { businessInfo } : {}),
          getModelPolicy: async () => ({ labels: { taskId: 'sdk-scene', subTask: 'sdk-subtask' } }),
        }),
      );
    } finally {
      unsubscribe();
    }
    expect(inference).toHaveBeenCalledWith(expect.objectContaining({
      qoder: expect.objectContaining({ identity: { sessionId: 'session', requestSetId: expect.any(String) }, business: expect.objectContaining({
        ...businessInfo, type: 'title_generation', sub_task: 'title_generation',
      }), taskRouting: { taskId: 'agent_summary', policyTaskId: 'sdk-scene' } }),
    }));
    const request = inference.mock.calls[0]![0] as { qoder: { identity: { sessionId: string; requestSetId: string } } };
    expect(request.qoder.identity.requestSetId).not.toBe(businessInfo.id);
    expect(ended).toContainEqual(request.qoder.identity);
    expect(businessInfo.type).toBe(type);
    expect(businessInfo.sub_task).toBe('parent-subtask');
  });

  // 【補足】テスト名の意味: 「新しいプロトコル（throwOnError: true）では生成エラーをそのまま投げ、
  // 旧来の呼び方では従来どおり null（タイトルなし）に縮退する」。
  it('新协议保留生成错误，旧入口继续降级为空标题', async () => {
    const failure = new Error('network unavailable');
    const { service } = setup(vi.fn().mockRejectedValue(failure));
    const options = { sessionId: 'session', description: 'title' };
    await expect(service.generateTitle({ ...options, throwOnError: true })).rejects.toBe(failure);
    await expect(service.generateTitle(options)).resolves.toBeNull();
  });

  // 【補足】各テスト前に spy・モックを元に戻す（describe 内の位置に関係なく全テストの前に実行される）。
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】呼び出し側が渡した customContext（テナント情報など）が、そのまま推論リクエストに渡ること。
  // モデル選択は purpose: 'title' だけで 1 回だけ行う。
  it('forwards customContext to the title provider request', async () => {
    const { service, select, inference } = setup();
    const customContext = Object.freeze({ tenant: 'alpha' });

    await service.generateTitle({
      sessionId: 'title-session',
      description: 'Fix auth flow',
      customContext,
    });

    expect(select).toHaveBeenCalledExactlyOnceWith({ purpose: 'title' });
    expect(inference).toHaveBeenCalledWith(
      expect.objectContaining({ customContext }),
    );
  });

  // 【補足】タイトル用テキストの抽出で除外するもの: スラッシュコマンド（/resume）、
  // システム由来の入力、isMeta の内部プロンプト、isMeta のアシスタント表示（Remote Control Connected）。
  // 人間の実際の依頼とアシスタントの実際の回答だけが残ることを確認する。
  // usage の即時関数は cloneUsage() の snake_case を createAssistantMessage が求める camelCase に変換している。
  it('extractConversationTitleText skips meta, command-style, and non-human user prompts', () => {
    const assistant = createAssistantMessage({
      messageId: 'assistant-1',

      model: 'test-model',
      stopReason: 'end_turn',

      usage: ((value) => ({
        inputTokens: value.input_tokens,
        outputTokens: value.output_tokens,
        cacheReadInputTokens: value.cache_read_input_tokens,
        cacheCreationInputTokens: value.cache_creation_input_tokens,
      }))(cloneUsage()),
      blocks: [{ type: 'text', text: 'I found the auth bug.' }],
    });
    const metaAssistant = createAssistantMessage({
      messageId: 'assistant-meta',

      model: 'test-model',
      stopReason: 'end_turn',

      usage: ((value) => ({
        inputTokens: value.input_tokens,
        outputTokens: value.output_tokens,
        cacheReadInputTokens: value.cache_read_input_tokens,
        cacheCreationInputTokens: value.cache_creation_input_tokens,
      }))(cloneUsage()),
      blocks: [{ type: 'text', text: 'Remote Control Connected' }],
    });
    metaAssistant.isMeta = true;

    const text = extractConversationTitleText([
      createUserMessage('Fix auth flow', { origin: { kind: 'human' } }),
      createUserMessage('/resume', { origin: { kind: 'human' } }),
      createUserMessage('system follow-up', { origin: { kind: 'system' } }),
      createUserMessage('hidden prompt', {
        isMeta: true,
        origin: { kind: 'human' },
      }),
      assistant,
      metaAssistant,
    ]);

    expect(text).toContain('Fix auth flow');
    expect(text).toContain('I found the auth bug.');
    expect(text).not.toContain('/resume');
    expect(text).not.toContain('system follow-up');
    expect(text).not.toContain('hidden prompt');
    expect(text).not.toContain('Remote Control Connected');
  });

  // 【補足】ユーザープロンプト内の <system-reminder> ブロックは、前後どちらにあってもタグごと除去される。
  it('extractConversationTitleText strips system-reminder blocks from user prompts', () => {
    const text = extractConversationTitleText([
      createUserMessage(
        'Fix auth flow\n\n<system-reminder>internal routing hint</system-reminder>',
        { origin: { kind: 'human' } },
      ),
      createUserMessage(
        '<system-reminder>hidden context</system-reminder>\n\nDebug CI',
        { origin: { kind: 'human' } },
      ),
    ]);

    expect(text).toContain('Fix auth flow');
    expect(text).toContain('Debug CI');
    expect(text).not.toContain('system-reminder');
    expect(text).not.toContain('internal routing hint');
    expect(text).not.toContain('hidden context');
  });

  // 【補足】既定の推論パラメータを検証する: lite モデル、maxTokens 64、推論（reasoning）なし、
  // タスクルーティング agent_summary、業務種別 title_generation、中断シグナル付き、
  // 「会話要約の専門家」として JSON Schema で出力させるシステムプロンプト。
  // 返ってきたタイトルを囲む引用符（"）は除去される。
  it('uses structured title generation defaults', async () => {
    const generateJson = vi
      .fn()
      .mockResolvedValue({ title: '"Fix auth flow on mobile"' });
    const { service } = setup(generateJson);

    const title = await service.generateTitle({
      sessionId: 'session-1',
      description: 'Fix auth flow on mobile devices',
      currentModel: 'qwen-max',
    });

    expect(title).toBe('Fix auth flow on mobile');
    expect(generateJson).toHaveBeenCalledWith(
      expect.objectContaining({
        model: expect.objectContaining({ key: 'lite' }),
        maxTokens: 64,
        reasoningEffort: 'none',
        identity: expect.objectContaining({ sessionId: 'session-1' }),
        taskRouting: { taskId: 'agent_summary' },
        business: expect.objectContaining({
          type: 'title_generation',
          sub_task: 'title_generation',
        }),
        signal: expect.any(AbortSignal),
        systemPrompt: expect.stringMatching(
          /You are an expert conversation summarizer[\s\S]*JSON Schema/,
        ),
        messages: [
          {
            role: 'user',
            content: 'Fix auth flow on mobile devices',
          },
        ],
      }),
    );
  });

  // 【補足】currentModel が 'auto' でも、モデルの決定はプロバイダー側の select に任せ、lite が選ばれる。
  it('selects lite through the provider even when the old catalog omits lite', async () => {
    const { service, select, inference } = setup();
    expect(
      await service.generateTitle({
        sessionId: 'session-1',
        description: 'Fix auth flow',
        currentModel: 'auto',
      }),
    ).toBe('Fix auth flow');
    expect(select).toHaveBeenCalledWith({ purpose: 'title' });
    expect(inference).toHaveBeenCalledWith(
      expect.objectContaining({
        model: expect.objectContaining({ key: 'lite' }),
      }),
    );
  });

  // 【補足】SDK のモデルポリシー取得関数（getModelPolicy）は 'title' 用途・セッション ID 等で呼ばれるが、
  // その結果を select の入力に追加しない（select は { purpose: 'title' } のまま）。
  it('reads SDK policy without extending the provider selection input', async () => {
    const getModelPolicy = vi.fn().mockResolvedValue(undefined);
    const { service, select } = setup();
    await service.generateTitle({
      sessionId: 'session-1',
      description: 'Fix auth',
      getModelPolicy,
    });
    expect(select).toHaveBeenCalledExactlyOnceWith({ purpose: 'title' });
    expect(getModelPolicy).toHaveBeenCalledWith(
      'title',
      'session-1',
      0,
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
  });

  // 【補足】ポリシー取得が失敗したら、モデル選択も推論も行わず null を返す。
  // ポリシー違反のモデルで勝手に生成しないための安全側の動作。
  it('skips title inference when SDK policy fails', async () => {
    const generateJson = vi.fn().mockResolvedValue({ title: 'Fix auth flow' });
    const getModelPolicy = vi
      .fn()
      .mockRejectedValue(new Error('policy failed'));
    const { service, select } = setup(generateJson);

    const title = await service.generateTitle({
      sessionId: 'session-1',
      description: 'Fix auth flow on mobile devices',
      currentModel: 'qwen-max',
      getModelPolicy,
    });

    expect(title).toBeNull();
    expect(generateJson).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  // 【補足】モデル選択が中断（AbortError）されたら推論しない。
  it('does not infer when provider selection is aborted', async () => {
    const { service, select, inference } = setup();
    select.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    expect(
      await service.generateTitle({
        sessionId: 'session-1',
        description: 'Fix auth',
      }),
    ).toBeNull();
    expect(inference).not.toHaveBeenCalled();
  });

  // 【補足】業務情報は sub_task だけを 'title_generation' にしたコピーを渡し、
  // 呼び出し元のオブジェクトには sub_task を追加しない（副作用を残さない）。
  it('preserves the selected model and session business attribution', async () => {
    const { service, select, inference } = setup();
    const businessInfo = { version: '1', id: 'parent-turn', model_key: 'auto' };
    await service.generateTitle({
      sessionId: 'session-1',
      description: 'Fix auth flow',
      businessInfo,
    });
    expect(select).toHaveBeenCalledWith({ purpose: 'title' });
    expect(inference).toHaveBeenCalledWith(
      expect.objectContaining({
        model: expect.objectContaining({ key: 'lite' }),
        identity: expect.objectContaining({ sessionId: 'session-1' }),
        business: { ...businessInfo, sub_task: 'title_generation' },
      }),
    );
    expect(businessInfo).not.toHaveProperty('sub_task');
  });

  // 【補足】サポートしていないモデル指定（SDK ポリシーのモデル、または modelOverride）がある場合、
  // 勝手に組み込みモデルへ置き換えて生成せず、null を返す。利用者の意図と異なるモデルで
  // 課金・生成してしまうのを防ぐため。%j は値を JSON で表示する Vitest の書式指定。
  it.each([
    { getModelPolicy: async () => ({ model: 'sdk-title' }) },
    { modelOverride: 'explicit-title' },
  ])(
    'does not silently substitute a built-in model for an unsupported override: %j',
    async (override) => {
      const { service, inference } = setup();
      expect(
        await service.generateTitle({
          sessionId: 'session-1',
          description: 'Fix auth',
          ...override,
        }),
      ).toBeNull();
      expect(inference).not.toHaveBeenCalled();
    },
  );

  // 【補足】タイトルは毎回同じ結果になるよう temperature 0 で生成し、maxTokens は
  // 選択されたモデルの出力上限（16）を超えない値に抑える。
  it('uses deterministic title settings and caps output by the selected model', async () => {
    const { service, select, inference } = setup();
    select.mockResolvedValueOnce({
      model: { key: 'lite', source: 'qwen-provider', limits: { maxOutputTokens: 16 } },
      config: { reasoningEffortLevel: 'none' },
    });
    await service.generateTitle({
      sessionId: 'session-1',
      description: 'Fix auth',
    });
    expect(inference).toHaveBeenCalledWith(
      expect.objectContaining({
        maxTokens: 16,
        temperature: 0,
        reasoningEffort: 'none',
      }),
    );
  });

  // 【補足】ポリシー取得中に中断シグナルが発火したら、その後のモデル選択・推論は行わない。
  it('stops before selection if SDK policy resolution is cancelled', async () => {
    const { service, select, inference } = setup();
    const controller = new AbortController();
    await service.generateTitle({
      sessionId: 'session-1',
      description: 'Fix auth',
      signal: controller.signal,
      getModelPolicy: async () => {
        controller.abort();
        return undefined;
      },
    });
    expect(select).not.toHaveBeenCalled();
    expect(inference).not.toHaveBeenCalled();
  });

  // 【補足】最大文字数（38）・最大単語数（4）を超えるタイトルは単語単位で切り詰める。
  it('applies maxChars and maxWords limits to generated titles', async () => {
    const generateJson = vi.fn().mockResolvedValue({
      title: 'Refactor remote title generation event reporting behavior',
    });
    const { service } = setup(generateJson);

    const title = await service.generateTitle({
      sessionId: 'session-1',
      description: 'Refactor remote title generation event reporting behavior',
      maxChars: 38,
      maxWords: 4,
    });

    expect(title).toBe('Refactor remote title generation');
  });

  // 【補足】中国語など空白で区切らない言語でも maxWords が適用される（単語分割して 4 語分に切る）。
  it('applies maxWords limits to non-ASCII titles for remote sessions', async () => {
    const generateJson = vi
      .fn()
      .mockResolvedValue({ title: '生成远程会话标题并同步到列表' });
    const { service } = setup(generateJson);

    const title = await service.generateTitle({
      sessionId: 'session-1',
      description: '生成远程会话标题并同步到列表',
      maxWords: 4,
    });

    expect(title).toBe('生成远程会话标题');
  });

  // 【補足】モデルが返したタイトル文字列がそのまま使われる（入力と言語が違っても書き換えない）。
  it('uses returned title text output', async () => {
    const generateJson = vi
      .fn()
      .mockResolvedValue({ title: 'List current directory contents' });
    const { service } = setup(generateJson);

    const title = await service.generateTitle({
      sessionId: 'session-1',
      description: '当前文件夹里有啥',
    });

    expect(title).toBe('List current directory contents');
  });

  // 【補足】空白だけの説明文では推論を呼ばずに null を返す。
  it('returns null when there is no usable input', async () => {
    const generateJson = vi.fn();
    const { service } = setup(generateJson);

    await expect(
      service.generateTitle({
        sessionId: 'session-1',
        description: '   ',
      }),
    ).resolves.toBeNull();

    expect(generateJson).not.toHaveBeenCalled();
  });

  // 【補足】構造化出力（JSON の title フィールド）に対しては、「思考過程っぽい文を除く」といった
  // 自由文向けの推測処理を適用せず、値をそのまま使う。
  it('does not apply reasoning heuristics to structured title content', async () => {
    const generateJson = vi.fn().mockResolvedValue({
      title: 'Analyze memory leak',
    });
    const { service } = setup(generateJson);

    const title = await service.generateTitle({
      sessionId: 'session-1',
      description: '当前文件夹里有啥',
    });

    expect(title).toBe('Analyze memory leak');
  });

  // 【補足】同様に、ツール呼び出しタグのように見える文字列でも、構造化出力の値なら除去しない。
  it('does not apply protocol heuristics to structured title content', async () => {
    const generateJson = vi.fn().mockResolvedValue({
      title:
        '<tool_call> <function=list_files> <path> .</path> </function> </tool_call>',
    });
    const { service } = setup(generateJson);

    const title = await service.generateTitle({
      sessionId: 'session-1',
      description: '看下项目结构',
    });

    expect(title).toBe(
      '<tool_call> <function=list_files> <path> .</path> </function> </tool_call>',
    );
  });

  // 【補足】1 回目が JSON でない応答なら再試行し、2 回目の ```json コードフェンス内の JSON を取り出して使う。
  // maxAttempts で試行回数の上限を指定する。
  it('retries malformed JSON and extracts a fenced structured response', async () => {
    const output = vi
      .fn()
      .mockResolvedValueOnce('not JSON')
      .mockResolvedValueOnce('```json\n{"title":"Fix auth flow"}\n```');
    const { service, inference } = setup(output);
    expect(
      await service.generateTitle({
        sessionId: 'session-1',
        description: 'Fix auth flow',
        maxAttempts: 2,
      }),
    ).toBe('Fix auth flow');
    expect(inference).toHaveBeenCalledTimes(2);
  });

  // 【補足】ネットワークエラーや HTTP 429/503 のような一時的なエラーは、タイトルサービス側では再試行しない
  // （リトライは下位の通信クライアントの責務）。推論は 1 回だけ呼ばれ、結果は null。
  // 二重にリトライすると待ち時間や課金が膨らむため。
  it.each([
    [
      'network',
      Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }),
    ],
    [
      'HTTP 429',
      Object.assign(new Error('Too many requests'), { status: 429 }),
    ],
    [
      'HTTP 503',
      Object.assign(new Error('Service unavailable'), { status: 503 }),
    ],
  ])('leaves %s request retries to the client', async (_kind, error) => {
    const { service, inference } = setup();
    inference.mockRejectedValueOnce(error);

    expect(
      await service.generateTitle({
        sessionId: 'session-1',
        description: 'Fix auth flow',
      }),
    ).toBeNull();
    expect(inference).toHaveBeenCalledTimes(1);
  });

  // 【補足】推論開始後に応答の読み取り（ストリーム）が失敗した場合も、推論をやり直さない。
  it('does not restart inference when reading the completed response fails', async () => {
    const { service, inference } = setup();
    inference.mockImplementationOnce(async () => ({
      completed: Promise.reject(
        Object.assign(new Error('Stream interrupted'), { code: 'ECONNRESET' }),
      ),
    }));

    expect(
      await service.generateTitle({
        sessionId: 'session-1',
        description: 'Fix auth flow',
      }),
    ).toBeNull();
    expect(inference).toHaveBeenCalledTimes(1);
  });

  // 【補足】title が文字列でない不正な出力でも、maxAttempts: 1 なら再試行せず null を返す。
  it('honors the one-attempt title option on invalid output', async () => {
    const { service, inference } = setup(
      vi.fn().mockResolvedValue({ title: 3 }),
    );
    expect(
      await service.generateTitle({
        sessionId: 'session-1',
        description: 'Fix auth flow',
        maxAttempts: 1,
      }),
    ).toBeNull();
    expect(inference).toHaveBeenCalledTimes(1);
  });

  // 【補足】生成がタイムアウト等で中断（AbortError）された場合は null を返す。
  it('returns null when generation aborts', async () => {
    const abortError = new Error('timed out');
    abortError.name = 'AbortError';
    const generateJson = vi.fn().mockRejectedValue(abortError);
    const { service } = setup(generateJson);

    await expect(
      service.generateTitle({
        sessionId: 'session-1',
        description: 'Fix auth flow on mobile devices',
      }),
    ).resolves.toBeNull();
  });
});
