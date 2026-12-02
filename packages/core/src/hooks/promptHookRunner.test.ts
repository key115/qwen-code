/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PromptHookRunner } from './promptHookRunner.js';
import {
  DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS,
  describeHookTimeout,
} from './hook-timeout.js';
import { HookEventName, HookType } from './types.js';
import type { PromptHookConfig, HookInput } from './types.js';
import type { Config } from '../config/config.js';
import {
  FinishReason,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';

// 【補足】このファイルの役割: PromptHookRunner（promptHookRunner.ts）の単体テスト。
// プロンプトフックは、設定プロンプトの $ARGUMENTS にフック入力 JSON を埋め込んで LLM に送り、
// LLM が返す {"ok": boolean, "reason"?, "additionalContext"?} を許可/ブロック判定に変換する。
// ここでは次を検証する:
//   - LLM 応答の解釈（ok/reason/additionalContext、Markdown コードブロック、思考パートの除外、
//     不正 JSON はフェイルオープン、空応答・MAX_TOKENS 切り詰めは非ブロッキングエラー）
//   - モデル選択（既定はメインモデル、指定時は resolveForModel で解決）と生成設定（temperature 等）
//   - タイムアウト・中断の outcome 判定と、describeHookTimeout（hook-timeout.ts）との一致
// 呼び出し元は hookRunner.ts の HookRunner。LLM 通信は generateContent をモックして実通信しない。

describe('PromptHookRunner', () => {
  let promptRunner: PromptHookRunner;
  let mockConfig: Config;
  let mockGenerateContent: ReturnType<typeof vi.fn>;
  let mockResolveForModel: ReturnType<typeof vi.fn>;

  // 【補足】Config スタブ: getContentGenerator はメインモデル（qwen-plus）用のジェネレーター、
  // getBaseLlmClient().resolveForModel はフックで model を指定したときに使われる別モデル（qwen-max）の解決。
  // どちらも同じ mockGenerateContent を返すので、送信リクエストは mock.calls で一律に確認できる。
  beforeEach(() => {
    vi.clearAllMocks();

    mockGenerateContent = vi.fn();
    mockResolveForModel = vi.fn().mockResolvedValue({
      contentGenerator: {
        generateContent: mockGenerateContent,
      },
      contentGeneratorConfig: { model: 'qwen-max' },
      model: 'qwen-max',
    });

    mockConfig = {
      getFastModel: vi.fn().mockReturnValue('qwen-turbo'),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'qwen-plus',
      }),
      getContentGenerator: vi.fn().mockReturnValue({
        generateContent: mockGenerateContent,
        generateContentStream: vi.fn(),
        embedContent: vi.fn(),
      }),
      getBaseLlmClient: vi.fn().mockReturnValue({
        resolveForModel: mockResolveForModel,
      }),
    } as unknown as Config;

    promptRunner = new PromptHookRunner(mockConfig);
  });

  const createMockInput = (overrides: Partial<HookInput> = {}): HookInput => ({
    session_id: 'test-session',
    transcript_path: '/test/transcript',
    cwd: '/test',
    hook_event_name: 'PreToolUse',
    timestamp: '2024-01-01T00:00:00Z',
    ...overrides,
  });

  const createMockConfig = (
    overrides: Partial<PromptHookConfig> = {},
  ): PromptHookConfig => ({
    type: HookType.Prompt,
    prompt: 'Evaluate this: $ARGUMENTS',
    ...overrides,
  });

  /** One assistant candidate holding `text` (or the given parts). （`text`（または指定パート配列）を持つアシスタント候補 1 件） */
  // 【補足】`...(finishReason && { finishReason })` は finishReason があるときだけプロパティを追加する書き方
  // （falsy をスプレッドすると何も追加されない）。
  const createMockResponse = (
    text: string | Part[],
    finishReason?: FinishReason,
  ): GenerateContentResponse =>
    ({
      candidates: [
        {
          content: {
            parts: typeof text === 'string' ? [{ text }] : text,
            role: 'assistant',
          },
          ...(finishReason && { finishReason }),
        },
      ],
    }) as GenerateContentResponse;

  /** Executes a PreToolUse prompt hook built from the given overrides. （指定の上書き値から組み立てた PreToolUse のプロンプトフックを実行する） */
  const run = (
    config: Partial<PromptHookConfig> = {},
    input: Partial<HookInput> = {},
    signal?: AbortSignal,
  ) =>
    promptRunner.execute(
      createMockConfig(config),
      HookEventName.PreToolUse,
      createMockInput(input),
      signal,
    );

  /** Runs with the model answering `text`. （モデルが `text` を返す状態で実行する） */
  const runWith = (
    text: string | Part[],
    config?: Partial<PromptHookConfig>,
    input?: Partial<HookInput>,
  ) => {
    mockGenerateContent.mockResolvedValue(createMockResponse(text));
    return run(config, input);
  };

  /** The request sent to generateContent for an `ok: true` run. （`ok: true` で実行したときに generateContent へ送られたリクエスト） */
  const requestFor = async (
    config?: Partial<PromptHookConfig>,
    input?: Partial<HookInput>,
  ) => {
    await runWith('{"ok": true}', config, input);
    return mockGenerateContent.mock.calls[0][0];
  };

  // 【補足】LLM へ送られたプロンプト本文（$ARGUMENTS 置換後）を取り出すヘルパー。
  const promptTextFor = async (
    config: Partial<PromptHookConfig>,
    input: Partial<HookInput>,
  ) =>
    (await requestFor(config, input)).contents?.[0]?.parts?.[0]?.text as string;

  // 【補足】fn の実行中だけ偽タイマー（fake timers）を有効にし、終了後は必ず実タイマーへ戻すヘルパー。
  // `<T>` はジェネリクス（Java の <T> メソッドと同じ）で、fn の戻り値の型をそのまま返す。
  const withFakeTimers = async <T>(fn: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers();
    try {
      return await fn();
    } finally {
      vi.useRealTimers();
    }
  };

  describe('execute', () => {
    // 【補足】ok: true → 許可（decision: 'allow'、outcome: 'success'）になることを検証。
    it('should execute prompt hook successfully with ok:true', async () => {
      const result = await runWith('{"ok": true}');

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('success');
      expect(result.output?.decision).toBe('allow');
      expect(mockGenerateContent).toHaveBeenCalled();
    });

    // 【補足】ok: false → ブロック（decision: 'block'、outcome: 'blocking'）となり reason が引き継がれることを検証。
    it('should execute prompt hook with blocking decision ok:false', async () => {
      const result = await runWith(
        '{"ok": false, "reason": "Security violation"}',
      );

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('blocking');
      expect(result.output?.decision).toBe('block');
      expect(result.output?.reason).toBe('Security violation');
    });

    // 【補足】additionalContext（モデルへ追加で渡す文脈）が hookSpecificOutput に入ることを検証。
    it('should handle response with additionalContext', async () => {
      const result = await runWith(
        '{"ok": true, "additionalContext": "Some useful info"}',
      );

      expect(result.success).toBe(true);
      expect(result.output?.hookSpecificOutput?.['additionalContext']).toBe(
        'Some useful info',
      );
    });

    // 【補足】Stop / SubagentStop では ok: true は「停止してよい」を意味するため、additionalContext を
    // 出力に含めない（含めるとエージェントに追加入力が渡り、停止が妨げられるため）ことを検証。
    it.each([HookEventName.Stop, HookEventName.SubagentStop])(
      'drops the additionalContext of ok:true on %s, which lets the agent stop',
      async (eventName) => {
        mockGenerateContent.mockResolvedValue(
          createMockResponse('{"ok": true, "additionalContext": "Looks done"}'),
        );
        const result = await promptRunner.execute(
          createMockConfig(),
          eventName,
          createMockInput(),
        );

        expect(result.output?.decision).toBe('allow');
        expect(result.output?.hookSpecificOutput).toBeUndefined();
      },
    );

    // 【補足】ブロック時も reason と additionalContext の両方が出力に入ることを検証。
    it('should handle blocking response with additionalContext', async () => {
      const result = await runWith(
        '{"ok": false, "reason": "Blocked", "additionalContext": "Context info"}',
      );

      expect(result.success).toBe(false);
      expect(result.output?.reason).toBe('Blocked');
      expect(result.output?.hookSpecificOutput?.['additionalContext']).toBe(
        'Context info',
      );
    });

    // 【補足】$ARGUMENTS がフック入力 JSON（ここでは cwd を含む）に置換されることを検証。
    it('should replace $ARGUMENTS placeholder with JSON input', async () => {
      const promptText = await promptTextFor(
        { prompt: 'Analyze this input: $ARGUMENTS and make a decision.' },
        { cwd: '/custom/path' },
      );

      expect(promptText).toContain('/custom/path');
      expect(promptText).not.toContain('$ARGUMENTS');
    });

    it('should use main model by default for API compatibility', async () => {
      // Main model (getModel) for reliability: the user is already authenticated with it.
      // 信頼性のためメインモデル（getModel）を使う: ユーザーはそのモデルで既に認証済みだから。
      // 【補足】高速モデル（getFastModel = qwen-turbo）ではなく qwen-plus が使われることを確認している。
      expect((await requestFor()).model).toBe('qwen-plus');
    });

    // 【補足】フック設定の model 指定時は resolveForModel(model, { failClosed: true }) で別モデルを解決して使うことを検証。
    // failClosed: true は、解決できないときにメインモデルへ黙ってフォールバックせず失敗させる指定。
    it('should use model override from config when specified', async () => {
      const callArg = await requestFor({ model: 'qwen-max' });

      expect(callArg.model).toBe('qwen-max');
      expect(mockResolveForModel).toHaveBeenCalledWith('qwen-max', {
        failClosed: true,
      });
    });

    // 【補足】リクエストの形はメインモデルではなく「解決後のモデル」の設定に合わせることを検証。
    // 別名 'fast' が推論（reasoning）モデル qwen-max に解決されたので、temperature を送らない。
    it('should shape requests for the resolved override model', async () => {
      mockResolveForModel.mockResolvedValue({
        contentGenerator: { generateContent: mockGenerateContent },
        contentGeneratorConfig: {
          model: 'qwen-max',
          reasoning: { effort: 'high' },
        },
        model: 'qwen-max',
      });

      const callArg = await requestFor({ model: 'fast' });
      expect(callArg.model).toBe('qwen-max');
      expect(callArg.config?.temperature).toBeUndefined();
    });

    // 【補足】LLM が ```json ... ``` のコードブロックで包んで返しても JSON として解釈できることを検証。
    it('should handle response wrapped in markdown code block', async () => {
      const result = await runWith('```json\n{"ok": true}\n```');

      expect(result.success).toBe(true);
      expect(result.output?.decision).toBe('allow');
    });

    it('should handle invalid JSON response (fail-open)', async () => {
      const result = await runWith('This is not JSON');

      // Fail-open: invalid response defaults to allow
      // フェイルオープン（fail-open）: 不正な応答は既定で許可扱いになる
      expect(result.success).toBe(true);
      expect(result.output?.decision).toBe('allow');
    });

    it('should handle empty response', async () => {
      const result = await runWith('');

      // Empty response is treated as non-blocking error
      // 空の応答は非ブロッキングエラーとして扱われる
      // 【補足】不正 JSON（許可扱い）とは異なり、空応答はエラー扱いだが continue: true で操作は止めない。
      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.output?.continue).toBe(true);
    });

    // 【補足】出力トークン上限（finishReason: MAX_TOKENS）で途中切れになった応答は、途中まで読めても
    // 判定に使わず非ブロッキングエラーにすることを検証（切れた JSON から誤判定しないため）。
    it('should treat truncated MAX_TOKENS response as non-blocking error', async () => {
      mockGenerateContent.mockResolvedValue(
        createMockResponse(
          '{"ok": false, "reason": "Bloc',
          FinishReason.MAX_TOKENS,
        ),
      );

      const result = await run();

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.output?.continue).toBe(true);
      expect(result.error?.message).toContain(
        'Response truncated due to token limit',
      );
    });

    // 【補足】ContentGenerator（LLM 呼び出し口）が未初期化の場合に非ブロッキングエラーになることを検証。
    it('should handle ContentGenerator not available', async () => {
      vi.mocked(mockConfig.getContentGenerator).mockReturnValue(
        undefined as unknown as ReturnType<
          typeof mockConfig.getContentGenerator
        >,
      );

      const result = await run();

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.error?.message).toContain('ContentGenerator not available');
    });

    it('should handle timeout', async () => {
      // A 5 s response against a 100 ms timeout.
      // 100ms のタイムアウトに対して 5 秒かかる応答。
      mockGenerateContent.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(createMockResponse('{"ok": true}')), 5000);
          }),
      );

      const result = await run({ timeout: 0.1 });

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('timeout');
    });

    // 【補足】別モデルの解決（resolveForModel）自体が遅い場合もタイムアウトが効き、
    // 後から解決が完了しても generateContent が呼ばれない（無駄な LLM 呼び出しをしない）ことを検証。
    it('should time out while resolving an override model', async () => {
      await withFakeTimers(async () => {
        let finishResolution: (() => void) | undefined;
        mockResolveForModel.mockReturnValue(
          new Promise((resolve) => {
            finishResolution = () =>
              resolve({
                contentGenerator: { generateContent: mockGenerateContent },
                contentGeneratorConfig: { model: 'qwen-max' },
                model: 'qwen-max',
              });
          }),
        );

        const execution = run({ model: 'qwen-max', timeout: 0.1 });
        await vi.advanceTimersByTimeAsync(100);
        const result = await execution;

        expect(result.outcome).toBe('timeout');
        finishResolution?.();
        await Promise.resolve();
        expect(mockGenerateContent).not.toHaveBeenCalled();
      });
    });

    // 【補足】既に中断済みのシグナルなら LLM を呼ばず cancelled になることを検証。
    it('should handle abort signal (already aborted)', async () => {
      const controller = new AbortController();
      controller.abort();

      const result = await run({}, {}, controller.signal);

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('cancelled');
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    // 【補足】ブロック時に stopReason へ reason が設定されることを検証。
    // 【注意: 実装との差異】テスト名は「エラーにフック名を含む」だが、実際にはフック名ではなく stopReason の値のみを確認している。
    it('should include hook name in error when blocking', async () => {
      const result = await runWith('{"ok": false, "reason": "Blocked"}', {
        name: 'security-check',
      });

      expect(result.success).toBe(false);
      expect(result.output?.stopReason).toBe('Blocked');
    });

    // 【補足】ok: false で reason が無い場合は既定の理由文が使われることを検証。
    it('should use default reason when ok:false without reason', async () => {
      const result = await runWith('{"ok": false}');

      expect(result.success).toBe(false);
      expect(result.output?.reason).toBe('Blocked by prompt hook');
    });

    it('should handle LLM error gracefully (non-blocking)', async () => {
      mockGenerateContent.mockRejectedValue(new Error('LLM API error'));

      const result = await run();

      // LLM errors are non-blocking (fail-open)
      // LLM のエラーは非ブロッキング（フェイルオープン）
      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.output?.continue).toBe(true);
    });

    // 【補足】応答形式（有効な JSON・ok フィールド）を指示するシステムプロンプトが送られることを検証。
    it('should pass system instruction with response format requirements', async () => {
      const systemInstruction = (await requestFor()).config?.systemInstruction;

      expect(systemInstruction).toBeDefined();
      expect(systemInstruction?.parts?.[0]?.text).toContain('valid JSON');
      expect(systemInstruction?.parts?.[0]?.text).toContain('ok');
    });

    it('should pass deterministic generation config for non-reasoning models', async () => {
      const callArg = await requestFor();

      // Deterministic, so allow/block gating is reliable across identical inputs.
      // 決定的（temperature 0）にして、同じ入力に対する許可/ブロック判定が安定するようにする。
      expect(callArg.config?.temperature).toBe(0);
      // The output is a tiny JSON object: cap tokens against runaway generations and cost.
      // 出力はごく小さな JSON なので、暴走生成とコストを防ぐためトークン数に上限を設ける。
      expect(callArg.config?.maxOutputTokens).toBe(500);
      // Prompt hooks must explicitly disable inherited reasoning.
      // プロンプトフックは、メイン設定から継承される推論（reasoning）を明示的に無効化しなければならない。
      expect(callArg.config?.reasoning).toBe(false);
      // Thoughts are stripped post-hoc; don't pay to generate them.
      // 思考（thought）パートは後で取り除かれるので、生成コストを払わないようにする。
      expect(callArg.config?.thinkingConfig).toEqual({
        includeThoughts: false,
      });
    });

    // 【補足】推論モデル（reasoning 設定あり、例: o3）は temperature 指定を受け付けないことがあるため
    // temperature を送らず、それ以外の設定（トークン上限・推論無効化）は維持することを検証。
    it('should omit temperature override for reasoning models', async () => {
      vi.mocked(mockConfig.getModel).mockReturnValue('o3');
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
        model: 'o3',
        reasoning: { effort: 'high' },
      });

      const callArg = await requestFor();
      expect(callArg.config?.temperature).toBeUndefined();
      expect(callArg.config?.maxOutputTokens).toBe(500);
      expect(callArg.config?.reasoning).toBe(false);
      expect(callArg.config?.thinkingConfig).toEqual({
        includeThoughts: false,
      });
    });

    // 【補足】偽タイマーでシステム時刻を固定し、実行時間（duration）が応答待ちの 50ms と一致することを検証。
    it('should track duration correctly', async () => {
      await withFakeTimers(async () => {
        vi.setSystemTime(0);
        const mockResponse = createMockResponse('{"ok": true}');
        mockGenerateContent.mockImplementation(
          () =>
            new Promise((resolve) => {
              setTimeout(() => resolve(mockResponse), 50);
            }),
        );

        const execution = run();
        await vi.advanceTimersByTimeAsync(50);
        const result = await execution;

        expect(result.duration).toBe(50);
      });
    });

    it('should handle multiple $ARGUMENTS placeholders', async () => {
      const promptText = await promptTextFor(
        { prompt: 'First: $ARGUMENTS, Second: $ARGUMENTS' },
        { cwd: '/test/path' },
      );

      // Both placeholders should be replaced
      // 両方のプレースホルダーが置換されているはず
      expect(promptText).toContain('/test/path');
      expect(promptText).not.toContain('$ARGUMENTS');
    });

    it('should handle special $ patterns in JSON without corruption', async () => {
      // cwd carries $ patterns that String.replace() would interpret; they must stay literal.
      // cwd には String.replace() が特殊解釈する $ パターンが含まれる。これらは文字どおり残らなければならない。
      // 【補足】replace の第 2 引数が文字列だと `$&`（一致部分）や `$$`（$ 1 文字）などが置換されてしまう。
      // 実装は置換関数 `() => jsonInput` を渡してこの解釈を回避している。
      const promptText = await promptTextFor(
        { prompt: 'Input: $ARGUMENTS' },
        { cwd: "/path/$& matched $` before $' after $$ dollar" },
      );

      expect(promptText).toContain('$&');
      expect(promptText).toContain('$`');
      expect(promptText).toContain("$'");
      expect(promptText).toContain('$$');
      expect(promptText).toContain('matched');
      expect(promptText).not.toContain('$ARGUMENTS');
    });

    // 【補足】thought: true の思考パートは無視し、通常のテキストパートだけを判定に使うことを検証。
    it('should handle response with thought parts filtered out', async () => {
      const result = await runWith([
        { thought: true, text: 'internal reasoning' },
        { text: '{"ok": true}' },
      ]);

      expect(result.success).toBe(true);
      expect(result.output?.decision).toBe('allow');
    });
  });

  // 【補足】outcome の判定を検証する群。要点は「エラーメッセージの文言ではなく、実際にどのシグナルが
  // 発火したか」でタイムアウト / キャンセル / 失敗を区別すること。
  describe('outcome', () => {
    /** A generateContent that settles only when its request is aborted. （リクエストが中断されたときだけ決着する generateContent） */
    const rejectOnRequestAbort = (message: string) =>
      mockGenerateContent.mockImplementation(
        (request: { config: { abortSignal: AbortSignal } }) =>
          new Promise((_, reject) => {
            request.config.abortSignal.addEventListener('abort', () =>
              reject(new Error(message)),
            );
          }),
      );

    it('reports its own timeout as timeout', async () => {
      await withFakeTimers(async () => {
        mockGenerateContent.mockReturnValue(new Promise(() => {}));

        const execution = run({ timeout: 0.1 });
        await vi.advanceTimersByTimeAsync(100);
        const result = await execution;

        expect(result.outcome).toBe('timeout');
        expect(result.success).toBe(false);
        expect(result.error?.message).toBe('Prompt hook timed out after 100ms');
      });
    });

    // 【補足】タイムアウトでリクエストが中断され、その中断エラーが先に reject されても outcome は timeout であることを検証。
    it('reports a timeout as timeout even when the aborted request rejects first', async () => {
      await withFakeTimers(async () => {
        rejectOnRequestAbort('Request was aborted.');

        const execution = run({ timeout: 0.1 });
        await vi.advanceTimersByTimeAsync(100);
        const result = await execution;

        expect(result.outcome).toBe('timeout');
      });
    });

    it('reports a caller abort during the request as cancelled', async () => {
      rejectOnRequestAbort('Request was aborted.');
      const controller = new AbortController();

      const execution = run({ timeout: 60 }, {}, controller.signal);
      await vi.waitFor(() => expect(mockGenerateContent).toHaveBeenCalled());
      controller.abort();
      const result = await execution;

      expect(result.outcome).toBe('cancelled');
      expect(result.success).toBe(false);
    });

    // 【補足】次の 2 件: プロバイダーのエラー文に "aborted" や "timed out" が含まれていても、自前のシグナルが
    // 発火していなければ cancelled / timeout ではなく通常の失敗（non_blocking_error）として扱うことを検証。
    it('reports a provider error that mentions an abort as a failure, not a cancel', async () => {
      mockGenerateContent.mockRejectedValue(
        new Error('Request aborted by server'),
      );

      const result = await run({}, {}, new AbortController().signal);

      expect(result.outcome).toBe('non_blocking_error');
    });

    it('reports a provider error that mentions a timeout as a failure, not a timeout', async () => {
      mockGenerateContent.mockRejectedValue(new Error('upstream timed out'));

      const result = await run();

      expect(result.outcome).toBe('non_blocking_error');
    });
  });

  // 【補足】実際のタイムアウト発火時刻が、表示用の describeHookTimeout（hook-timeout.ts）の値と一致することを検証する群。
  describe('timeout matches describeHookTimeout', () => {
    /** Under fake timers: still pending after `pendingMs`, and the outcome 1 ms later. （偽タイマー下で `pendingMs` 経過時点でまだ未決着か、およびその 1ms 後の outcome を返す） */
    const runUntil = (
      config: Partial<PromptHookConfig>,
      pendingMs: number,
    ): Promise<{ pendingAfter: boolean; outcome: string | undefined }> =>
      withFakeTimers(async () => {
        mockGenerateContent.mockReturnValue(new Promise(() => {}));
        let settled = false;
        const execution = run(config).then((result) => {
          settled = true;
          return result;
        });
        await vi.advanceTimersByTimeAsync(pendingMs);
        const pendingAfter = !settled;
        await vi.advanceTimersByTimeAsync(1);
        const result = await execution;
        return { pendingAfter, outcome: result.outcome };
      });

    it('times out a configured value in seconds at the described delay', async () => {
      expect(describeHookTimeout(HookType.Prompt, 1).timeoutMs).toBe(1000);
      expect(await runUntil({ timeout: 1 }, 999)).toEqual({
        pendingAfter: true,
        outcome: 'timeout',
      });
    });

    it('times out an unconfigured hook at the described default', async () => {
      const defaultMs = DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS * 1000;
      expect(describeHookTimeout(HookType.Prompt, undefined).timeoutMs).toBe(
        defaultMs,
      );
      expect(await runUntil({}, defaultMs - 1)).toEqual({
        pendingAfter: true,
        outcome: 'timeout',
      });
    });

    it('times out a negative timeout at once, as described', async () => {
      // Real timers: Node runs a negative delay after 1 ms.
      // 実タイマーを使う: Node は負の遅延を 1ms 後に実行する。
      // 【補足】HTTP フック（負値は無制限）と違い、プロンプトフックでは負のタイムアウトは「使えない値」として即時タイムアウトになる。
      expect(describeHookTimeout(HookType.Prompt, -1)).toEqual({
        timeoutMs: 1,
        source: 'unusable',
        ignoredConfiguredValue: false,
      });
      mockGenerateContent.mockReturnValue(new Promise(() => {}));
      const started = Date.now();
      const result = await run({ timeout: -1 });
      expect(result.outcome).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });

  // 【補足】【注意: 実装との差異】describe 名は createPromptHookRunner ファクトリだが、実際にはコンストラクタ
  // `new PromptHookRunner()` を呼んでおり、ファクトリ関数（promptHookRunner.ts の createPromptHookRunner）は使っていない。
  describe('createPromptHookRunner factory', () => {
    it('should create runner with config', () => {
      const runner = new PromptHookRunner(mockConfig);
      expect(runner).toBeDefined();
    });
  });
});
