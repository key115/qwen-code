/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type OpenAI from 'openai';
import { DeepSeekOpenAICompatibleProvider } from './deepseek.js';
import { determineProvider } from '../index.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import type { Config } from '../../../config/config.js';
import { AuthType } from '../../../utils/auth-type.js';

// 【補足】このファイルの役割: ./deepseek.ts（DeepSeekOpenAICompatibleProvider）のテスト。
// 主な検証対象:
// 1. isDeepSeekProvider(): ホスト名 api.deepseek.com 系、またはモデル名に "deepseek" を含むかの判定
//    （../index.ts の determineProvider() がプロバイダー選択に使う）
// 2. buildRequest():
//    - 配列形式の content を文字列に平坦化（画像入力が有効なら保持）
//    - 全アシスタントメッセージに reasoning_content を補う（思考モードの要件、issue #3695）
//    - 標準の `reasoning: { effort }` を DeepSeek 独自の最上位 `reasoning_effort` に変換
//      （公式ホストのときだけ。../../deepseek-reasoning.ts の applyDeepSeekReasoningEffort）
// 3. isDeepSeekHostname(): なりすましホストを弾く厳密なホスト名判定
// 4. getDefaultGenerationConfig(): 既定で temperature を固定しないこと

// Mock OpenAI client to avoid real network calls
// 実際のネットワーク通信を避けるため OpenAI クライアントをモックする
// 【補足】`vi.mock(モジュール名, ファクトリー)` はそのモジュールの import を差し替える。
// default エクスポート（OpenAI クラス）を、渡された設定を保持するだけのオブジェクトを返す関数に置き換えている。
vi.mock('openai', () => ({
  default: vi.fn().mockImplementation((config) => ({
    config,
  })),
}));

describe('DeepSeekOpenAICompatibleProvider', () => {
  let provider: DeepSeekOpenAICompatibleProvider;
  let mockContentGeneratorConfig: ContentGeneratorConfig;
  let mockCliConfig: Config;

  // 【補足】各テスト前にモックの呼び出し履歴をクリアし、公式ホスト + deepseek-chat の既定設定で
  // プロバイダーを作り直す。
  beforeEach(() => {
    vi.clearAllMocks();

    mockContentGeneratorConfig = {
      apiKey: 'test-api-key',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
    } as ContentGeneratorConfig;

    mockCliConfig = {
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
    } as unknown as Config;

    provider = new DeepSeekOpenAICompatibleProvider(
      mockContentGeneratorConfig,
      mockCliConfig,
    );
  });

  // 【補足】withConfig: 既定設定に overrides を重ねた設定を作る。
  // providerFor: baseUrl とモデル名を指定してプロバイダーを生成する。
  const withConfig = (overrides: Partial<ContentGeneratorConfig>) =>
    ({ ...mockContentGeneratorConfig, ...overrides }) as ContentGeneratorConfig;

  const providerFor = (baseUrl: string, model: string) =>
    new DeepSeekOpenAICompatibleProvider(
      withConfig({ baseUrl, model }),
      mockCliConfig,
    );

  // 【補足】プロバイダー選択の判定（ホスト名 OR モデル名）のテスト群。
  describe('isDeepSeekProvider', () => {
    const isDeepSeek = (baseUrl: string, model: string) =>
      DeepSeekOpenAICompatibleProvider.isDeepSeekProvider(
        withConfig({ baseUrl, model }),
      );

    it('returns true when baseUrl includes deepseek', () => {
      const result = DeepSeekOpenAICompatibleProvider.isDeepSeekProvider(
        mockContentGeneratorConfig,
      );
      expect(result).toBe(true);
    });

    it('returns false when neither baseUrl nor model match deepseek', () => {
      expect(isDeepSeek('https://api.example.com/v1', 'gpt-4o')).toBe(false);
    });

    // 【補足】sglang / vLLM などで DeepSeek モデルをセルフホストしている場合も、
    // モデル名から DeepSeek プロバイダーが選ばれる（issue #3613）。
    it('returns true for deepseek model on a non-deepseek baseUrl (e.g. sglang) — issue #3613', () => {
      expect(
        isDeepSeek('https://my-sglang.example.com:8000/v1', 'deepseek-v4-pro'),
      ).toBe(true);
    });

    it('matches model name case-insensitively', () => {
      expect(isDeepSeek('https://my-vllm.example.com/v1', 'DeepSeek-R1')).toBe(
        true,
      );
    });
  });

  describe('buildRequest', () => {
    const userPromptId = 'prompt-123';

    /** Builds `{ model, messages: [user 'hi'], ...fields }` through `target`. （`{ model, messages: [user 'hi'], ...fields }` を `target` の buildRequest に通して組み立てる） */
    // 【補足】第 2 引数は分割代入（destructuring）と既定値を組み合わせたオプション引数。
    // 結果は `Record<string, unknown>` にキャストし、SDK の型に無い reasoning_effort なども
    // `r['reasoning_effort']` の形で検査できるようにしている。
    const buildHi = (
      fields: Record<string, unknown>,
      {
        model = 'deepseek-v4-pro',
        target = provider,
        promptId = userPromptId,
      } = {},
    ) =>
      target.buildRequest(
        {
          model,
          messages: [{ role: 'user', content: 'hi' }],
          ...fields,
        } as unknown as OpenAI.Chat.ChatCompletionCreateParams,
        promptId,
      ) as unknown as Record<string, unknown>;

    // 【補足】DeepSeek 公式ホストでない（モデル名だけで選ばれた）エンドポイントでは、
    // DeepSeek 独自の最上位段階 'max' を汎用の上限 'xhigh' に丸め、reasoning_effort への変換もしない。
    it('caps max on an unverified endpoint that merely has deepseek in the model name', () => {
      const model = 'deepseek-r1-distill';
      const result = buildHi(
        { reasoning: { effort: 'max' } },
        {
          model,
          target: providerFor('https://llm.example.com/v1', model),
          promptId: 'prompt-id',
        },
      );

      expect(result['reasoning']).toEqual({ effort: 'xhigh' });
      expect(result['reasoning_effort']).toBeUndefined();
    });

    // 【補足】公式ホスト（api.deepseek.com）なら 'max' をそのまま reasoning_effort として送る。
    it('keeps the max tier on a verified DeepSeek host', () => {
      const model = 'deepseek-reasoner';
      const result = buildHi(
        { reasoning: { effort: 'max' } },
        {
          model,
          target: providerFor('https://api.deepseek.com/v1', model),
          promptId: 'prompt-id',
        },
      );

      expect(result['reasoning_effort']).toBe('max');
    });

    // 【補足】設定の extra_body で送信時のモデル名が 'company-alias' に上書きされる場合、
    // 推論プロファイルは（設定上の deepseek-v4-pro ではなく）実際に送られるモデル名で解決されること。
    // ここでは 'company-alias' が 'openai-reasoning' プロファイルなので、DeepSeek 形式の
    // reasoning_effort には変換されず、標準の reasoning オブジェクトのまま送られる。
    // mockImplementation で getResolvedModelConfig をモデル名に応じて異なる値を返すよう差し替えている。
    it('uses the final wire model profile when extra_body overrides the model', () => {
      mockCliConfig.getResolvedModelConfig = vi
        .fn()
        .mockImplementation((_authType: AuthType, model: string) => ({
          capabilities: {
            reasoning: {
              profile:
                model === 'company-alias'
                  ? 'openai-reasoning'
                  : 'deepseek-openai',
              efforts: ['high', 'max'],
              defaultEffort: 'high',
            },
          },
        }));
      const target = new DeepSeekOpenAICompatibleProvider(
        withConfig({
          authType: AuthType.USE_OPENAI,
          model: 'deepseek-v4-pro',
          extra_body: {
            model: 'company-alias',
            reasoning: { effort: 'max' },
          },
        }),
        mockCliConfig,
      );

      const result = buildHi({}, { target });
      expect(result['model']).toBe('company-alias');
      expect(result['reasoning']).toEqual({ effort: 'max' });
      expect(result['reasoning_effort']).toBeUndefined();
    });

    /** Builds a deepseek-chat request holding one user message. （ユーザーメッセージ 1 件だけを持つ deepseek-chat 向けリクエストを組み立てる） */
    // 【補足】元の request と buildRequest() の結果の両方を返し、元が変更されていないことも検査できるようにしている。
    const buildUser = (content: unknown) => {
      const request = {
        model: 'deepseek-chat',
        messages: [{ role: 'user', content }],
      } as OpenAI.Chat.ChatCompletionCreateParams;
      return { request, result: provider.buildRequest(request, userPromptId) };
    };

    // 【補足】content のテキストパート配列が "\n\n" 区切りの 1 つの文字列に平坦化され、
    // 元のリクエストの content は配列のまま（イミュータブルに処理されている）ことを検証する。
    it('converts array content into a string', () => {
      const { request, result } = buildUser([
        { type: 'text', text: 'Hello' },
        { type: 'text', text: ' world' },
      ]);

      expect(result.messages).toHaveLength(1);
      expect(result.messages?.[0]).toEqual({
        role: 'user',
        content: 'Hello\n\n world',
      });
      expect(request.messages?.[0].content).toEqual([
        { type: 'text', text: 'Hello' },
        { type: 'text', text: ' world' },
      ]);
    });

    // 【補足】既に文字列の content はそのまま。
    it('leaves string content unchanged', () => {
      const { result } = buildUser('Hello world');
      expect(result.messages?.[0].content).toBe('Hello world');
    });

    // 【補足】配列内に素の文字列とテキストパートが混在していても平坦化できる。
    it('handles plain string parts in the content array', () => {
      const { result } = buildUser(['Hello', { type: 'text', text: ' world' }]);
      expect(result.messages?.[0]).toEqual({
        role: 'user',
        content: 'Hello\n\n world',
      });
    });

    // 【補足】画像入力が無効な設定では、画像などテキスト以外のパートを
    // `[Unsupported content type: <type>]` というプレースホルダー文字列に置き換える。
    it('replaces non-text parts with a placeholder', () => {
      const { result } = buildUser([
        { type: 'text', text: 'Hello ' },
        {
          type: 'image_url',
          image_url: { url: 'https://example.com/image.png' },
        },
      ]);

      expect(result.messages?.[0]).toEqual({
        role: 'user',
        content: 'Hello \n\n[Unsupported content type: image_url]',
      });
    });

    // 【補足】modalities.image が true（画像入力有効）なら平坦化せず、画像パートを保持して送る。
    // 公式ホストと、モデル名で選ばれる第三者ゲートウェイ（opencode.ai）の両方で確認する。
    // `satisfies` は「型に適合するかを検査しつつ、推論された具体的な型は保つ」演算子
    // （`as` のような強制キャストではない）。structuredClone で深いコピーを作り、元が変わらないことも検証する。
    it.each(['https://opencode.ai/zen/go/v1', 'https://api.deepseek.com'])(
      'preserves image parts when image input is enabled on %s',
      (baseUrl) => {
        const config = withConfig({
          baseUrl,
          model: 'deepseek-v4-flash-vision-exp',
          modalities: { image: true },
        });
        const visionProvider = determineProvider(config, mockCliConfig);
        const expectedMessage = {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image' },
            {
              type: 'image_url',
              image_url: { url: 'https://example.com/image.png' },
            },
          ],
        } satisfies OpenAI.Chat.ChatCompletionUserMessageParam;
        const originalRequest: OpenAI.Chat.ChatCompletionCreateParams = {
          model: 'deepseek-v4-flash-vision-exp',
          messages: [structuredClone(expectedMessage)],
        };

        const result = visionProvider.buildRequest(
          originalRequest,
          userPromptId,
        );

        expect(visionProvider).toBeInstanceOf(DeepSeekOpenAICompatibleProvider);
        expect(result.messages?.[0]).toEqual(expectedMessage);
        expect(originalRequest.messages[0]).toEqual(expectedMessage);
      },
    );

    // 【補足】テスト用のツール呼び出し（glob ツール）を毎回新しいオブジェクトとして作るファクトリー。
    const globCall = () => ({
      id: 'call_1',
      type: 'function',
      function: { name: 'glob', arguments: '{"pattern":"**/*.md"}' },
    });

    /** Builds a deepseek-v4-flash request and returns its second message. （deepseek-v4-flash 向けリクエストを組み立て、その 2 番目のメッセージを返す） */
    const secondMessage = (messages: unknown[]) =>
      provider.buildRequest(
        {
          model: 'deepseek-v4-flash',
          messages,
        } as OpenAI.Chat.ChatCompletionCreateParams,
        userPromptId,
      ).messages?.[1] as { role: string; reasoning_content?: string };

    // https://github.com/QwenLM/qwen-code/issues/3695 — DeepSeek's thinking
    // mode rejects subsequent requests when any prior assistant turn omits
    // reasoning_content, even if the model itself returned no reasoning text.
    // The provider must always send the field.
    //
    // 日本語
    // https://github.com/QwenLM/qwen-code/issues/3695 — DeepSeek の思考モード（thinking mode）は、
    // 過去のアシスタントターンのどれか 1 つでも reasoning_content が欠けていると、
    // モデル自身が思考テキストを返していなかった場合でも後続のリクエストを拒否する。
    // そのためプロバイダーは常にこのフィールドを送らなければならない。
    // 【補足】ツール呼び出しのみ（content: null）のアシスタントに空文字が補われることを検証する。
    it('injects empty reasoning_content on tool-calling assistant turns missing it', () => {
      const assistant = secondMessage([
        { role: 'user', content: 'list markdown files' },
        { role: 'assistant', content: null, tool_calls: [globCall()] },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: 'Found 2 matching file(s)',
        },
      ]);

      expect(assistant.role).toBe('assistant');
      expect(assistant.reasoning_content).toBe('');
    });

    // 【補足】既存の reasoning_content は空文字で上書きしない。
    it('preserves existing reasoning_content on tool-calling assistant turns', () => {
      const assistant = secondMessage([
        { role: 'user', content: 'list markdown files' },
        {
          role: 'assistant',
          content: null,
          reasoning_content: 'Let me glob first.',
          tool_calls: [globCall()],
        },
      ]);

      expect(assistant.reasoning_content).toBe('Let me glob first.');
    });

    // 【補足】ツール呼び出しの無い通常の応答にも空文字が補われる。
    it('injects empty reasoning_content on assistant turns without tool_calls', () => {
      const assistant = secondMessage([
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ]);

      expect(assistant.reasoning_content).toBe('');
    });

    // https://api-docs.deepseek.com/zh-cn/api/create-chat-completion —
    // DeepSeek expects a flat `reasoning_effort` body parameter (low/high/max);
    // the standard `reasoning: { effort }` shape from the OpenAI pipeline
    // would otherwise be ignored.
    //
    // 日本語
    // https://api-docs.deepseek.com/zh-cn/api/create-chat-completion —
    // DeepSeek はフラットな（最上位の）`reasoning_effort` ボディパラメーター（low/high/max）を期待する。
    // OpenAI パイプラインが作る標準の `reasoning: { effort }` 形式のままでは無視されてしまう。
    // 【補足】変換後は入れ子の reasoning を削除し、両方を送らないことも確認する。
    it('translates `reasoning.effort` into top-level `reasoning_effort`', () => {
      const r = buildHi({ reasoning: { effort: 'max' } });

      expect(r['reasoning_effort']).toBe('max');
      expect(r['reasoning']).toBeUndefined();
    });

    // 【補足】'high' はそのまま 'high' として reasoning_effort に移される。
    it('passes through `reasoning_effort: high` unchanged', () => {
      const r = buildHi({ reasoning: { effort: 'high' } });

      expect(r['reasoning_effort']).toBe('high');
      expect(r['reasoning']).toBeUndefined();
    });

    // 【補足】後方互換のため受け付けている 'xhigh' は、現行の公式モデルが受け付ける 'high' に丸める。
    it("maps backward-compat 'xhigh' effort to 'high' for current official models", () => {
      const r = buildHi({ reasoning: { effort: 'xhigh' } });

      expect(r['reasoning_effort']).toBe('high');
    });

    // 【補足】'low' は維持、'medium' は 'high' に寄せる（DeepSeek の段階に medium が無いため【推測】）。
    it('preserves low and maps medium to high on current official models', () => {
      expect(
        buildHi({ reasoning: { effort: 'low' } })['reasoning_effort'],
      ).toBe('low');
      expect(
        buildHi({ reasoning: { effort: 'medium' } })['reasoning_effort'],
      ).toBe('high');
    });

    // 【補足】呼び出し側が最上位 reasoning_effort を明示している場合、入れ子の effort で上書きしない。
    it('preserves an explicitly set top-level `reasoning_effort` (no clobber)', () => {
      const r = buildHi({
        reasoning_effort: 'max',
        reasoning: { effort: 'high' },
      });

      // Top-level value wins; nested shape is stripped to avoid sending both.
      // 最上位の値が優先され、両方を送らないよう入れ子の形式は取り除かれる。
      expect(r['reasoning_effort']).toBe('max');
      expect(r['reasoning']).toBeUndefined();
    });

    // 【補足】reasoning オブジェクトから effort だけを取り除き、budget_tokens など他の項目は残す。
    // `50_000` は数値リテラルの桁区切り（Java の 50_000 と同じ）。
    it('keeps the rest of the `reasoning` object when only `effort` is stripped', () => {
      const r = buildHi({
        reasoning: { effort: 'max', budget_tokens: 50_000 },
      });

      expect(r['reasoning_effort']).toBe('max');
      expect(r['reasoning']).toEqual({ budget_tokens: 50_000 });
    });

    // 【補足】reasoning 指定が無いリクエストには何も追加しない。
    it('leaves a request without `reasoning.effort` untouched', () => {
      const r = buildHi({});

      expect(r['reasoning_effort']).toBeUndefined();
      expect(r['reasoning']).toBeUndefined();
    });

    it('does NOT translate reasoning_effort on a non-DeepSeek hostname (model-name fallback only)', () => {
      // The provider class is selected by `isDeepSeekProvider`, which matches
      // the broader hostname-OR-model rule (covers sglang/vllm self-hosting
      // DeepSeek models). But the DeepSeek-specific `reasoning_effort` body
      // shape only ships on actual DeepSeek hostnames; otherwise a strict
      // OpenAI-compat backend would see an unexpected request shape change.
      // Content flattening still runs (a model-format constraint, not a
      // wire-shape one).
      //
      // 日本語
      // プロバイダークラスは `isDeepSeekProvider` によって選ばれ、これはより広い
      // 「ホスト名 OR モデル名」のルールに一致する（sglang/vllm で DeepSeek モデルを
      // セルフホストしている場合をカバーする）。しかし DeepSeek 固有の `reasoning_effort`
      // ボディ形式は実際の DeepSeek ホスト名でのみ送る。そうしないと、厳格な OpenAI 互換
      // バックエンドが想定外のリクエスト形式の変化を受け取ってしまう。
      // content の平坦化はそれでも実行される（これは送信形式ではなく、モデル形式の制約のため）。
      const selfHostedProvider = providerFor(
        'https://my-sglang.example.com:8000/v1',
        'deepseek-v4-pro',
      );

      const originalRequest = {
        model: 'deepseek-v4-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: { effort: 'max' },
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;

      const result = selfHostedProvider.buildRequest(
        originalRequest,
        userPromptId,
      );
      const r = result as unknown as Record<string, unknown>;

      // reasoning_effort NOT injected. The nested object still ships, but the
      // tier is capped to the generic ceiling: the same hostname rule that
      // withholds DeepSeek's wire shape also withholds DeepSeek's ladder, so
      // an unverified backend never receives a `max` it may reject.
      //
      // 日本語
      // reasoning_effort は注入されない。入れ子のオブジェクトはそのまま送られるが、段階は
      // 汎用の上限に丸められる。DeepSeek の送信形式を差し控えるのと同じホスト名ルールが
      // DeepSeek の段階表（ladder）も差し控えるため、未検証のバックエンドが拒否しうる
      // `max` を受け取ることはない。
      expect(r['reasoning_effort']).toBeUndefined();
      expect(r['reasoning']).toEqual({ effort: 'xhigh' });
      // Content flattening still ran.
      // content の平坦化は実行されている。
      expect((result.messages?.[0] as { content: unknown }).content).toBe('hi');
    });
  });

  // 【補足】公式ホスト判定（モデル名は見ない）のテスト群。DeepSeek 固有の送信形式を
  // 適用してよいかの判定に使われるため、なりすましに強いことが重要。
  describe('isDeepSeekHostname', () => {
    const isHost = (config: Partial<ContentGeneratorConfig>) =>
      DeepSeekOpenAICompatibleProvider.isDeepSeekHostname(
        config as ContentGeneratorConfig,
      );

    it('matches api.deepseek.com baseUrls', () => {
      expect(isHost({ baseUrl: 'https://api.deepseek.com/v1' })).toBe(true);
    });

    it('does NOT match a self-hosted host even when model name is deepseek', () => {
      expect(
        isHost({
          baseUrl: 'https://my-sglang.example.com:8000/v1',
          model: 'deepseek-v4-pro',
        }),
      ).toBe(false);
    });

    it('matches subdomains of api.deepseek.com', () => {
      expect(isHost({ baseUrl: 'https://us.api.deepseek.com/v1' })).toBe(true);
    });

    it('rejects hostile hostnames that contain api.deepseek.com as a substring', () => {
      // Naive substring matching would let an attacker route requests
      // through e.g. `api.deepseek.com.evil.com` and inject the
      // DeepSeek-only `reasoning_effort` body parameter into a non-DeepSeek
      // backend. Parse with `new URL` and match the hostname exactly.
      //
      // 日本語
      // 単純な部分文字列一致だと、攻撃者が例えば `api.deepseek.com.evil.com` 経由で
      // リクエストを流させ、DeepSeek 専用の `reasoning_effort` ボディパラメーターを
      // DeepSeek 以外のバックエンドに注入できてしまう。`new URL` で解析し、ホスト名を厳密に照合すること。
      // 【補足】ケース: 後ろに別ドメイン / パスに含むだけ / 区切りのドットが無い / ハイフン区切りの別ドメイン。
      for (const baseUrl of [
        'https://api.deepseek.com.evil.com/v1',
        'https://evil.com/api.deepseek.com/v1',
        'https://api.deepseek.comevil.com/v1',
        'https://api-deepseek-com.example.com/v1',
      ]) {
        expect(isHost({ baseUrl })).toBe(false);
      }
    });

    it('treats invalid URLs as non-DeepSeek', () => {
      expect(isHost({ baseUrl: 'not-a-url' })).toBe(false);
      expect(isHost({ baseUrl: '' })).toBe(false);
    });
  });

  describe('getDefaultGenerationConfig', () => {
    // 【補足】DeepSeek では既定の生成設定（temperature の固定など）を一切付けず、
    // サーバー側の既定値に任せることを検証する。
    it('does not force a deterministic temperature by default', () => {
      expect(provider.getDefaultGenerationConfig()).toEqual({});
    });
  });
});
