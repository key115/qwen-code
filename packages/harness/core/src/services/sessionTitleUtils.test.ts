/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sessionTitleUtils.ts の単体テスト。
// セッションタイトルを AI に生成させ、トランスクリプト（会話履歴ファイル .jsonl）へ ai-title として保存する流れを検証する。
// - generateSessionTitleForCurrentSession(): 現在のセッション用。履歴を読み、既存タイトルの有無・会話の進み具合・
//   中断などを確認してから SessionTitleService でタイトルを生成し、writer.recordAiTitle() で書き込む。
// - generateRemoteSessionTitleForMessages(): リモートセッション用。メッセージ配列から直接タイトルを返す。
// - resolveTitleBusiness(): タイトル生成の課金・帰属単位（business）をどのユーザーメッセージから取るか決める。
// SessionTitleService（実際に LLM を呼ぶ部分）はモックに差し替え、LLM 通信なしでフロー制御だけを確認する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  resolveTitleBusiness,
  generateRemoteSessionTitleForMessages,
  generateSessionTitleForCurrentSession,
} from './sessionTitleUtils.js';

// 【補足】vi.hoisted() は vi.mock() より先に評価される領域で変数を作るための仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、通常の const をファクトリ内で参照できない。
// mockReadForResume: 履歴ストアの readForResume()（セッション履歴の読み込み）の代役。
// mockGenerateTitle: SessionTitleService.generateTitle()（LLM によるタイトル生成）の代役。
const { mockReadForResume, mockGenerateTitle } = vi.hoisted(() => ({
  mockReadForResume: vi.fn(),
  mockGenerateTitle: vi.fn(),
}));

// 【補足】SessionTitleService をモック化し、new したインスタンスの generateTitle が mockGenerateTitle になるようにする。
vi.mock('./sessionTitleService.js', () => ({
  SessionTitleService: vi.fn().mockImplementation(() => ({
    generateTitle: mockGenerateTitle,
  })),
}));

describe('sessionTitleUtils', () => {
  const SESSION_ID = 'session-ai-1';
  const SESSION_PATH = `/tmp/${SESSION_ID}.jsonl`;
  const USER_UUID = 'user-ai-1';
  const LEAF_UUID = 'leaf-ai-1';

  let mockConfig: Config;

  // 【補足】readForResume() の戻り値（履歴の読み込み結果）を組み立てるヘルパー。
  // 既定では「ユーザー発言 'Fix auth flow' → アシスタント応答」の 2 件で、末尾（leaf）がアシスタント応答。
  // metadata.customTitles はユーザーが付けたタイトル、aiTitles は AI が付けたタイトル（キーはセッション ID）。
  // writerState.mainParentUuid は会話ツリーの現在の末端メッセージ UUID。overrides で各値を差し替える。
  // Partial<...> は全プロパティを省略可能にする型（Java にはない TypeScript のユーティリティ型）。
  function createEmptyLoadResult(
    overrides: Partial<{
      customTitles: Map<string, string>;
      aiTitles: Map<string, string>;
      leafUuid: string;
      messages: Array<ReturnType<typeof createUserMessage>>;
    }> = {},
  ) {
    const assistant = createAssistantMessage({
      messageId: 'assistant-ai-1',

      model: 'test-model',
      stopReason: 'end_turn',

      // 【補足】cloneUsage() が返す snake_case のトークン使用量を、メッセージが期待する camelCase へ変換して渡している。
      usage: ((value) => ({
        inputTokens: value.input_tokens,
        outputTokens: value.output_tokens,
        cacheReadInputTokens: value.cache_read_input_tokens,
        cacheCreationInputTokens: value.cache_creation_input_tokens,
      }))(cloneUsage()),
      blocks: [{ type: 'text', text: 'I found the auth bug.' }],
    });

    return {
      metadata: {
        customTitles: overrides.customTitles ?? new Map<string, string>(),
        aiTitles: overrides.aiTitles ?? new Map<string, string>(),
      },
      writerState: { mainParentUuid: overrides.leafUuid ?? LEAF_UUID },
      messages: overrides.messages ?? [
        {
          ...createUserMessage('Fix auth flow', {
            origin: { kind: 'human' },
            requestSetId: 'title-business',
            businessModelKey: 'ultimate',
          }),
          uuid: USER_UUID,
        },
        {
          ...assistant,
          uuid: LEAF_UUID,
        },
      ],
    };
  }

  // 【補足】トランスクリプト書き込み役（writer）のモック。recordAiTitle が呼ばれたか＝タイトルが保存されたか、で判定する。
  function createMockWriter(
    overrides: {
      sessionId?: string;
      sessionPath?: string;
      recordAiTitle?: ReturnType<typeof vi.fn>;
    } = {},
  ) {
    const recordAiTitle =
      overrides.recordAiTitle ?? vi.fn().mockResolvedValue(undefined);
    return {
      recordAiTitle,
      getSessionId: vi.fn().mockReturnValue(overrides.sessionId ?? SESSION_ID),
      getSessionFilePath: vi
        .fn()
        .mockReturnValue(overrides.sessionPath ?? SESSION_PATH),
    };
  }

  // 【補足】generateSessionTitleForCurrentSession() の標準引数。leafUuidAtSubmit は「タイトル生成を依頼した時点の末端メッセージ」。
  // これが読み込んだ履歴の末端と一致しない場合、会話がすでに先へ進んでいるとみなされる。
  function buildArgs(
    writer: ReturnType<typeof createMockWriter>,
    signal: AbortSignal = new AbortController().signal,
  ) {
    return {
      config: mockConfig,
      writer: writer as never,
      leafUuidAtSubmit: LEAF_UUID,
      signal,
    };
  }

  // 【補足】各テスト前にモックを初期化。Config はセッション ID・モデル名・履歴ストアだけを持つ最小モック。
  // `as unknown as Config` は、本物の Config 型と構造が合わないモックを強制的にその型として扱うための二段キャスト。
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadForResume.mockReset();
    mockGenerateTitle.mockReset();

    mockConfig = {
      getSessionId: vi.fn().mockReturnValue(SESSION_ID),
      getModel: vi.fn().mockReturnValue('qwen-max'),
      getTranscriptStore: vi.fn().mockReturnValue({
        repository: vi.fn().mockReturnValue({
          readForResume: mockReadForResume,
        }),
      }),
    } as unknown as Config;

    mockReadForResume.mockResolvedValue(createEmptyLoadResult());
    mockGenerateTitle.mockResolvedValue('Fix auth flow on mobile');
  });

  // 【補足】「2 回の履歴読み込みはいずれも期限付きで、LLM 呼び出し前に読み込み許可（admission）を解放する」。
  // 実装は読み込みのたびに beginResumeRead() で短いリース（attempt）を取り、finally で attempt.finish() する。
  // generateTitle の実行時点で 1 回目の attempt.signal が aborted＝解放済みであることを確認する。
  // これが無いと、時間のかかる LLM 呼び出しの間ずっとプロセス全体の読み込み枠を占有してしまう。
  // 読み込みは「生成前」と「書き込み直前（並行して付いたタイトルの確認用）」の 2 回。
  it('bounds both reads and releases admission before model generation', async () => {
    mockGenerateTitle.mockImplementationOnce(async () => {
      const options = mockReadForResume.mock.calls[0][1];
      expect(options.attempt.signal.aborted).toBe(true);
      return 'Bounded title';
    });
    const writer = createMockWriter();
    await generateSessionTitleForCurrentSession(buildArgs(writer));
    expect(mockReadForResume).toHaveBeenCalledTimes(2);
    for (const [, options] of mockReadForResume.mock.calls) {
      expect(options).toMatchObject({
        sessionId: SESSION_ID,
        consistency: 'flush-pending',
      });
      expect(options.attempt.signal.aborted).toBe(true);
    }
    expect(writer.recordAiTitle).toHaveBeenCalledWith('Bounded title');
  });

  // 【補足】正常系: 生成したタイトルが現在のモデル名付きで依頼され、recordAiTitle で保存される。
  it('writes the generated ai-title on the happy path', async () => {
    const writer = createMockWriter();

    await generateSessionTitleForCurrentSession(buildArgs(writer));

    expect(mockGenerateTitle).toHaveBeenCalledTimes(1);
    expect(mockGenerateTitle).toHaveBeenCalledWith(
      expect.objectContaining({
        currentModel: 'qwen-max',
      }),
    );
    expect(writer.recordAiTitle).toHaveBeenCalledWith(
      'Fix auth flow on mobile',
    );
  });

  // 【補足】description（最初のプロンプト文）が渡された場合は、履歴が無く（null）アシスタント応答もまだ無くても
  // タイトルを生成・保存し、onTitleWritten に 'fresh-ai'（新規 AI 生成）で通知する。
  // 初回入力直後に早くタイトルを表示したいケースに対応。
  it('generates and publishes a title from the first prompt before an assistant response exists', async () => {
    mockReadForResume.mockResolvedValue(null);
    const writer = createMockWriter();
    const onTitleWritten = vi.fn();

    await generateSessionTitleForCurrentSession({
      config: mockConfig,
      writer: writer as never,
      businessInfo: { id: 'first-turn-business', version: '1.0.0' },
      description: 'Fix the mobile authentication flow',
      signal: new AbortController().signal,
      onTitleWritten,
    });

    expect(mockGenerateTitle).toHaveBeenCalledWith(
      expect.objectContaining({
        businessInfo: expect.objectContaining({ id: 'first-turn-business' }),
        description: 'Fix the mobile authentication flow',
        currentModel: 'qwen-max',
      }),
    );
    expect(writer.recordAiTitle).toHaveBeenCalledWith(
      'Fix auth flow on mobile',
    );
    expect(onTitleWritten).toHaveBeenCalledWith(
      'Fix auth flow on mobile',
      'fresh-ai',
    );
  });

  // 【補足】帰属先 business（課金・追跡の単位）が特定できない場合は自動生成しない。
  // 履歴が null で businessInfo も渡されていないため、resolveTitleBusiness() が undefined を返す。
  it('skips automatic title generation when no owning business can be identified', async () => {
    mockReadForResume.mockResolvedValue(null);
    await generateSessionTitleForCurrentSession({
      config: mockConfig,
      writer: createMockWriter() as never,
      description: 'An unattributed prompt',
      signal: new AbortController().signal,
    });
    expect(mockGenerateTitle).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーが手動で付けたタイトル（custom title）があれば、description があっても生成せず、
  // 既存タイトルを 'existing-custom' として通知し直すだけにする（ユーザーの意図を上書きしない）。
  it('does not replace a custom title when generating from the first prompt', async () => {
    mockReadForResume.mockResolvedValueOnce(
      createEmptyLoadResult({
        customTitles: new Map([[SESSION_ID, 'User title']]),
      }),
    );
    const writer = createMockWriter();
    const onTitleWritten = vi.fn();

    await generateSessionTitleForCurrentSession({
      config: mockConfig,
      writer: writer as never,
      description: 'Fix the mobile authentication flow',
      signal: new AbortController().signal,
      onTitleWritten,
    });

    expect(mockGenerateTitle).not.toHaveBeenCalled();
    expect(writer.recordAiTitle).not.toHaveBeenCalled();
    expect(onTitleWritten).toHaveBeenCalledWith(
      'User title',
      'existing-custom',
    );
  });

  // 【補足】description なしで履歴から生成する場合、モデルのアシスタント応答が 1 件も無ければスキップする。
  // ユーザー発言だけでは会話の内容が定まらないため。
  it('skips current-session title generation until a model assistant response exists', async () => {
    mockReadForResume.mockResolvedValueOnce(
      createEmptyLoadResult({
        leafUuid: USER_UUID,
        messages: [
          {
            ...createUserMessage('Fix auth flow', {
              origin: { kind: 'human' },
              requestSetId: 'title-business',
              businessModelKey: 'ultimate',
            }),
            uuid: USER_UUID,
          },
        ],
      }),
    );
    const writer = createMockWriter();

    await generateSessionTitleForCurrentSession({
      ...buildArgs(writer),
      leafUuidAtSubmit: USER_UUID,
    });

    expect(mockGenerateTitle).not.toHaveBeenCalled();
    expect(writer.recordAiTitle).not.toHaveBeenCalled();
  });

  // 【補足】既存の custom title は再生成せず、そのまま再通知する（UI 側が表示を復元できるように）。
  it('republishes an existing custom title without regenerating', async () => {
    mockReadForResume.mockResolvedValueOnce(
      createEmptyLoadResult({
        customTitles: new Map([[SESSION_ID, 'User title']]),
      }),
    );
    const writer = createMockWriter();
    const onTitleWritten = vi.fn();

    await generateSessionTitleForCurrentSession({
      ...buildArgs(writer),
      onTitleWritten,
    });

    expect(mockGenerateTitle).not.toHaveBeenCalled();
    expect(writer.recordAiTitle).not.toHaveBeenCalled();
    expect(onTitleWritten).toHaveBeenCalledWith(
      'User title',
      'existing-custom',
    );
  });

  // 【補足】既存の ai-title も、既定（allowOverwriteAiTitle=false）では再生成せず 'existing-ai' で再通知する。
  it('republishes an existing ai-title without regenerating by default', async () => {
    mockReadForResume.mockResolvedValueOnce(
      createEmptyLoadResult({
        aiTitles: new Map([[SESSION_ID, 'Prior AI title']]),
      }),
    );
    const writer = createMockWriter();
    const onTitleWritten = vi.fn();

    await generateSessionTitleForCurrentSession({
      ...buildArgs(writer),
      onTitleWritten,
    });

    expect(mockGenerateTitle).not.toHaveBeenCalled();
    expect(writer.recordAiTitle).not.toHaveBeenCalled();
    expect(onTitleWritten).toHaveBeenCalledWith(
      'Prior AI title',
      'existing-ai',
    );
  });

  // 【補足】既存 ai-title の中身は解釈しない不透明なデータとして扱う。
  // ツール呼び出しタグのような変な文字列でも、検証・修正・再生成をせずそのまま通知する。
  it('treats existing ai-title content as opaque metadata', async () => {
    const existingTitle =
      '<tool_call> <function=list_files> <path> .</path> </function> </tool_call>';
    mockReadForResume.mockResolvedValueOnce(
      createEmptyLoadResult({
        aiTitles: new Map([[SESSION_ID, existingTitle]]),
      }),
    );
    const writer = createMockWriter();
    const onTitleWritten = vi.fn();

    await generateSessionTitleForCurrentSession({
      ...buildArgs(writer),
      onTitleWritten,
    });

    expect(mockGenerateTitle).not.toHaveBeenCalled();
    expect(writer.recordAiTitle).not.toHaveBeenCalled();
    expect(onTitleWritten).toHaveBeenCalledWith(existingTitle, 'existing-ai');
  });

  // 【補足】allowOverwriteAiTitle: true のときは既存の ai-title があっても再生成して上書きする。
  it('regenerates when overwrite is allowed', async () => {
    mockReadForResume.mockResolvedValueOnce(
      createEmptyLoadResult({
        aiTitles: new Map([[SESSION_ID, 'Prior AI title']]),
      }),
    );
    const writer = createMockWriter();

    await generateSessionTitleForCurrentSession({
      ...buildArgs(writer),
      allowOverwriteAiTitle: true,
    });

    expect(mockGenerateTitle).toHaveBeenCalledTimes(1);
    expect(writer.recordAiTitle).toHaveBeenCalledWith(
      'Fix auth flow on mobile',
    );
  });

  // 【補足】writer のセッション ID と Config の現在セッション ID が違う（セッション切り替え後の古い writer）場合は、
  // 履歴を読むことすらせず終了する。別セッションにタイトルを書き込む事故を防ぐ。
  it('skips when the writer session does not match the config session', async () => {
    const writer = createMockWriter({ sessionId: 'stale-session' });

    await generateSessionTitleForCurrentSession(buildArgs(writer));

    expect(mockReadForResume).not.toHaveBeenCalled();
    expect(mockGenerateTitle).not.toHaveBeenCalled();
    expect(writer.recordAiTitle).not.toHaveBeenCalled();
  });

  // 【補足】読み込んだ履歴の末端（leaf）が leafUuidAtSubmit と違う＝依頼後に会話が進んだ場合はスキップ。
  // 古い時点の会話内容でタイトルを作らないため。
  it('skips when the conversation leaf has already advanced', async () => {
    mockReadForResume.mockResolvedValueOnce(
      createEmptyLoadResult({ leafUuid: 'advanced-leaf' }),
    );
    const writer = createMockWriter();

    await generateSessionTitleForCurrentSession(buildArgs(writer));

    expect(mockGenerateTitle).not.toHaveBeenCalled();
    expect(writer.recordAiTitle).not.toHaveBeenCalled();
  });

  // 【補足】競合対策: LLM 生成中に別経路でタイトルが付いた場合（2 回目の読み込みで aiTitles に存在）、書き込まない。
  // mockResolvedValueOnce を連結すると、1 回目・2 回目の呼び出しで別の値を返せる。
  it('skips when a title lands during generation', async () => {
    mockReadForResume
      .mockResolvedValueOnce(createEmptyLoadResult())
      .mockResolvedValueOnce(
        createEmptyLoadResult({
          aiTitles: new Map([[SESSION_ID, 'Concurrent title']]),
        }),
      );
    const writer = createMockWriter();

    await generateSessionTitleForCurrentSession(buildArgs(writer));

    expect(mockGenerateTitle).toHaveBeenCalledTimes(1);
    expect(writer.recordAiTitle).not.toHaveBeenCalled();
  });

  // 【補足】生成中に付いた ai-title が変な中身でも、内容に関係なく「既にある」ことを優先して上書きしない。
  it('does not overwrite opaque ai-title content that lands during generation', async () => {
    mockReadForResume
      .mockResolvedValueOnce(createEmptyLoadResult())
      .mockResolvedValueOnce(
        createEmptyLoadResult({
          aiTitles: new Map([
            [
              SESSION_ID,
              '<tool_call> <function=list_files> <path> .</path> </function> </tool_call>',
            ],
          ]),
        }),
      );
    const writer = createMockWriter();

    await generateSessionTitleForCurrentSession(buildArgs(writer));

    expect(mockGenerateTitle).toHaveBeenCalledTimes(1);
    expect(writer.recordAiTitle).not.toHaveBeenCalled();
  });

  // 【補足】一方、生成中に会話の末端が進んだだけなら書き込む。leaf の確認は生成前の 1 回目の読み込みだけで行い、
  // 2 回目の読み込みはタイトル競合の確認だけに使うため。
  it('writes when the transcript leaf advances during title generation', async () => {
    mockReadForResume
      .mockResolvedValueOnce(createEmptyLoadResult())
      .mockResolvedValueOnce(
        createEmptyLoadResult({ leafUuid: 'advanced-leaf' }),
      );
    const writer = createMockWriter();

    await generateSessionTitleForCurrentSession(buildArgs(writer));

    expect(mockGenerateTitle).toHaveBeenCalledTimes(1);
    expect(writer.recordAiTitle).toHaveBeenCalledWith(
      'Fix auth flow on mobile',
    );
  });

  // 【補足】中断シグナル（AbortSignal）が既に abort 済みなら書き込まない（ユーザーの中断やセッション終了に従う）。
  it('skips when aborted before the write', async () => {
    const controller = new AbortController();
    controller.abort();
    const writer = createMockWriter();

    await generateSessionTitleForCurrentSession(
      buildArgs(writer, controller.signal),
    );

    expect(writer.recordAiTitle).not.toHaveBeenCalled();
  });

  // 【補足】タイトル生成は付加的な機能なので、LLM 側が失敗（Promise が reject）しても例外を外へ投げず undefined で終わる。
  // これが無いと、タイトル生成の失敗で本来の会話処理まで巻き込まれる恐れがある。
  it('never throws when the title service rejects', async () => {
    mockGenerateTitle.mockRejectedValueOnce(new Error('title failure'));
    const writer = createMockWriter();

    await expect(
      generateSessionTitleForCurrentSession(buildArgs(writer)),
    ).resolves.toBeUndefined();
  });

  // 【補足】リモートセッション用関数も同じ SessionTitleService を使い、リモート用の固定パラメータ
  // （promptId='remote-title-generation'、最大 8 語、試行 1 回）と、ユーザーメッセージ由来の business
  // （requestSetId → id、businessModelKey → model_key）を渡すことを確認する。
  it('generates remote titles through the dedicated session title service', async () => {
    const assistant = createAssistantMessage({
      messageId: 'remote-assistant-1',

      model: 'test-model',
      stopReason: 'end_turn',

      // 【補足】cloneUsage() が返す snake_case のトークン使用量を、メッセージが期待する camelCase へ変換して渡している。
      usage: ((value) => ({
        inputTokens: value.input_tokens,
        outputTokens: value.output_tokens,
        cacheReadInputTokens: value.cache_read_input_tokens,
        cacheCreationInputTokens: value.cache_creation_input_tokens,
      }))(cloneUsage()),
      blocks: [{ type: 'text', text: 'I found the auth bug.' }],
    });

    const title = await generateRemoteSessionTitleForMessages({
      config: mockConfig,
      messages: [
        {
          uuid: 'remote-user-1',
          type: 'user',
          timestamp: '2026-04-14T00:00:00.000Z',
          origin: { kind: 'human' },
          requestSetId: 'title-business',
          businessModelKey: 'ultimate',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Fix auth flow' }],
          },
        },
        {
          ...assistant,
          uuid: 'remote-assistant-1',
          timestamp: '2026-04-14T00:00:01.000Z',
        },
      ],
    });

    expect(title).toBe('Fix auth flow on mobile');
    expect(mockGenerateTitle).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ type: 'user' }),
          expect.objectContaining({ type: 'assistant' }),
        ]),
        businessInfo: expect.objectContaining({
          id: 'title-business',
          model_key: 'ultimate',
        }),
        promptId: 'remote-title-generation',
        maxWords: 8,
        maxAttempts: 1,
        currentModel: 'qwen-max',
      }),
    );
  });

  // 【補足】古い記録で businessModelKey が無い場合、現在のモデル（qwen-max）で勝手に埋めず model_key を付けない。
  // 過去のターンを現在のモデル設定に誤って帰属させないため。
  it('does not substitute the current model for an old title business without a snapshot', async () => {
    const load = createEmptyLoadResult();
    const owner = load.messages.find((message) => message.type === 'user');
    if (owner?.type === 'user') delete owner.businessModelKey;
    await generateRemoteSessionTitleForMessages({
      config: mockConfig,
      messages: load.messages,
    });
    const business = mockGenerateTitle.mock.calls[0][0].businessInfo;
    expect(business.id).toBe('title-business');
    expect(business).not.toHaveProperty('model_key');
  });

  // 【補足】リモートでもアシスタント応答が無ければ生成せず null を返す。
  it('does not generate remote titles before a model assistant response exists', async () => {
    const title = await generateRemoteSessionTitleForMessages({
      config: mockConfig,
      messages: [
        createUserMessage('Fix auth flow', { origin: { kind: 'human' } }),
      ],
    });

    expect(title).toBeNull();
    expect(mockGenerateTitle).not.toHaveBeenCalled();
  });

  // 【補足】リモート操作接続時に挿入される「Remote Control Connected」という合成アシスタントメッセージは、
  // モデルの本当の応答として数えない（isTitleEligibleAssistantMessage で除外される）。
  it('does not treat the remote-control connected boundary as a model response', async () => {
    const remoteControlAssistant = createAssistantMessage({
      messageId: 'remote-control-assistant',

      model: 'lite',
      stopReason: 'end_turn',

      // 【補足】cloneUsage() が返す snake_case のトークン使用量を、メッセージが期待する camelCase へ変換して渡している。
      usage: ((value) => ({
        inputTokens: value.input_tokens,
        outputTokens: value.output_tokens,
        cacheReadInputTokens: value.cache_read_input_tokens,
        cacheCreationInputTokens: value.cache_creation_input_tokens,
      }))(cloneUsage()),
      blocks: [{ type: 'text', text: 'Remote Control Connected' }],
    });

    const title = await generateRemoteSessionTitleForMessages({
      config: mockConfig,
      messages: [
        createUserMessage('Fix auth flow', { origin: { kind: 'human' } }),
        remoteControlAssistant,
      ],
    });

    expect(title).toBeNull();
    expect(mockGenerateTitle).not.toHaveBeenCalled();
  });

  // 【補足】メッセージが空なら null を返し、LLM も呼ばない。
  it('returns null for remote title generation when there is no visible conversation', async () => {
    const title = await generateRemoteSessionTitleForMessages({
      config: mockConfig,
      messages: [],
    });

    expect(title).toBeNull();
    expect(mockGenerateTitle).not.toHaveBeenCalled();
  });
});

// 【補足】resolveTitleBusiness() のテスト群: タイトル生成の business（requestSetId / businessIdentity）を
// どのユーザーメッセージから引き継ぐか。引数は (sessionId, messages, description?, sourceUserMessageId?)。
// 選び方の概要:
// 1. sourceUserMessageId があれば、その UUID のメッセージ（businessIdentity 必須）を使う。
// 2. 無ければ、description から抽出した本文と一致する候補が 1 件ならそれを使う。
// 3. 一致が 0 件または複数なら、最初に実行された実ユーザーメッセージにフォールバック。
// 4. description 自体が無ければ、最新の候補を使う。
describe('control title business attribution', () => {
  // 【補足】「メッセージ ID で添付や改行を含む本文を解決し、同じ本文が重複しても元のターンの帰属を変えない」。
  // 同一本文の 2 件を ID 指定で区別できること、存在しない ID や businessIdentity の無いメッセージは undefined になることを確認。
  // JSON.parse(JSON.stringify(...)) は永続化後（シリアライズ往復）のデータを模すためのディープコピー。
  it('按消息 ID 解析附件和换行正文，重复正文不改变原轮次归属', async () => {
    const first = createUserMessage('分析截图\n附件引用：/tmp/example.png', {
      uuid: 'user-a', requestSetId: 'turn-a',
      businessIdentity: { id: 'turn-a', product: 'app', type: 'agent', model_key: 'ultimate' },
    });
    const second = createUserMessage('分析截图\n附件引用：/tmp/example.png', {
      uuid: 'user-b', requestSetId: 'turn-b',
      businessIdentity: { id: 'turn-b', product: 'app', type: 'code_review', model_key: 'auto' },
    });
    const messages = JSON.parse(JSON.stringify([first, second]));
    expect(await resolveTitleBusiness('session', messages, '分析截图', first.uuid))
      .toMatchObject(first.businessIdentity!);
    expect(await resolveTitleBusiness('session', messages, '分析截图', second.uuid))
      .toMatchObject(second.businessIdentity!);
    expect(await resolveTitleBusiness('session', messages, '分析截图', 'missing')).toBeUndefined();
    delete first.businessIdentity;
    expect(await resolveTitleBusiness('session', [first], '分析截图', first.uuid)).toBeUndefined();
  });

  // 【補足】requestSetId（business ID）と businessModelKey を持つユーザーメッセージを作るヘルパー。
  function owner(text: string, id: string, model: string) {
    const message = createUserMessage(text);
    message.requestSetId = id;
    message.businessModelKey = model;
    return message;
  }
  // 【補足】「ラッパー付き本文が一意に一致する場合、そのメッセージの business 情報を継承する」。
  // 委譲元タグや <context> が付いていても、抽出後の本文 '修复登录' で照合されることを確認する。
  it('包装正文唯一匹配时继承对应消息的业务身份', async () => {
    const message = createUserMessage('<qoder_delegated_input_sources>来源</qoder_delegated_input_sources>\n修复登录', {
      requestSetId: 'delegated-turn',
      businessIdentity: { id: 'delegated-turn', product: 'app', type: 'agent', model_key: 'ultimate' },
    });
    expect(await resolveTitleBusiness('session', [owner('第一条', 'first', 'auto'), message], '修复登录'))
      .toMatchObject(message.businessIdentity!);
    expect(await resolveTitleBusiness('session', [owner('第一条', 'first', 'auto'), message], '<context>其他来源</context>\n修复登录'))
      .toMatchObject(message.businessIdentity!);
  });

  // 【補足】「description が無いとき business 名は新しい本文から取り、末尾の内部コンテキストが帰属元を奪ってはいけない」。
  // <loaded_context> だけのメッセージはタイトル本文が null なので候補から外れる。
  // 後半: type が code_review のときは name がセッション ID（'session'）になる【推測】createQueryBusinessInfo の仕様による。
  it('无 description 时业务名称取新正文，末条内部上下文不能抢占来源', async () => {
    const message = createUserMessage('<context>来源</context>\n修复登录', {
      requestSetId: 'turn',
      businessIdentity: { id: 'turn', product: 'app', type: 'agent', model_key: 'ultimate' },
    });
    const messages = [message, owner('<loaded_context>内部提示</loaded_context>', 'internal', 'auto')];
    expect(await resolveTitleBusiness('session', messages)).toMatchObject({ ...message.businessIdentity, name: '修复登录' });
    expect(await resolveTitleBusiness('session', messages, undefined, message.uuid))
      .toMatchObject({ ...message.businessIdentity, name: '修复登录' });
    message.businessIdentity = { ...message.businessIdentity!, type: 'code_review' };
    expect(await resolveTitleBusiness('session', messages)).toMatchObject({ ...message.businessIdentity, name: 'session' });
  });

  // 【補足】「ID を渡さない旧形式の呼び出しでも、一意に一致したメッセージの business スナップショット全体を引き継ぐ」。
  it('无 ID 兼容调用继承唯一匹配消息的完整业务快照', async () => {
    const message = createUserMessage('review this change', {
      requestSetId: 'original-turn',
      businessIdentity: { id: 'original-turn', product: 'app', type: 'code_review', model_key: 'ultimate' },
    });
    expect(await resolveTitleBusiness('session', [message], 'review this change'))
      .toMatchObject(message.businessIdentity!);
  });
  // 【補足】途中でモデルを切り替えても、古いタイトルは元のターン（とそのモデル）に帰属し続ける。
  it('keeps an old title on its original turn after another model is selected', async () => {
    const messages = [
      owner('first', 'business-a', 'ultimate'),
      owner('second', 'business-b', 'auto'),
    ];
    expect(
      await resolveTitleBusiness('session', messages, 'first'),
    ).toMatchObject({ id: 'business-a', model_key: 'ultimate' });
    expect(
      await resolveTitleBusiness('session', messages, 'second'),
    ).toMatchObject({ id: 'business-b', model_key: 'auto' });
  });
  // 【補足】添付の付与などで実行時本文と表示本文が食い違い一致しない場合、最初に実行されたユーザーメッセージに帰属させる。
  it('falls back to the first executed user message when attachment text differs after a follow-up', async () => {
    const messages = [
      owner('分析图片 附件：颜色样例.png', 'first-turn', 'ultimate'),
      owner('继续', 'follow-up', 'auto'),
    ];
    expect(
      await resolveTitleBusiness('session', messages, '分析图片\n请简要回答'),
    ).toMatchObject({ id: 'first-turn', model_key: 'ultimate' });
  });

  // 【補足】同じ本文が複数ある（曖昧）または一致なしの場合も、最初のユーザーメッセージを採用する。
  it('uses the first executed user message for ambiguous text matches', async () => {
    const messages = [
      owner('same', 'a', 'ultimate'),
      owner('same', 'b', 'auto'),
    ];
    expect(
      await resolveTitleBusiness('session', messages, 'same'),
    ).toMatchObject({ id: 'a', model_key: 'ultimate' });
    expect(
      await resolveTitleBusiness('session', messages, 'unknown'),
    ).toMatchObject({ id: 'a', model_key: 'ultimate' });
  });

  // 【補足】フォールバック候補から、メタメッセージ（isMeta）、system 由来の入力、business ID（requestSetId）の無いメッセージを除外する。
  // 候補が 1 件も無ければ undefined。
  it('excludes metadata, non-human input and messages without business IDs from fallback', async () => {
    const excluded = [
      { ...owner('metadata', 'meta', 'auto'), isMeta: true },
      {
        ...owner('system input', 'system', 'auto'),
        origin: { kind: 'system' },
      },
      createUserMessage('not executed'),
    ];
    expect(
      await resolveTitleBusiness(
        'session',
        [
          ...excluded,
          owner('first', 'first-turn', 'ultimate'),
          owner('second', 'second-turn', 'auto'),
        ],
        'display text',
      ),
    ).toMatchObject({ id: 'first-turn', model_key: 'ultimate' });
    expect(
      await resolveTitleBusiness('session', excluded, 'display text'),
    ).toBeUndefined();
    expect(await resolveTitleBusiness('session', [], 'first')).toBeUndefined();
  });

  // 【補足】description が無い場合は従来どおり最新のターンに帰属させる。
  it('preserves the latest-turn behavior when no description is supplied', async () => {
    expect(
      await resolveTitleBusiness('session', [
        owner('first', 'first-turn', 'ultimate'),
        owner('second', 'second-turn', 'auto'),
      ]),
    ).toMatchObject({ id: 'second-turn', model_key: 'auto' });
  });
});
