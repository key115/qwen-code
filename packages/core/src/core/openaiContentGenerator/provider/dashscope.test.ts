/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  type MockedFunction,
} from 'vitest';
import OpenAI from 'openai';
import {
  DashScopeOpenAICompatibleProvider,
  selectDashScopeThinkingKnob,
} from './dashscope.js';
import { determineProvider } from '../index.js';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { AuthType } from '../../contentGenerator.js';
import type { ReasoningEffort } from '../../reasoning-effort.js';
import {
  DEFAULT_TIMEOUT,
  DEFAULT_MAX_RETRIES,
  DISABLED_REQUEST_TIMEOUT_MS,
} from '../constants.js';
import { trailingReattachPartCount } from '../../../services/image-payload-references.js';
import { appendAutoMemoryContext } from '../../../memory/request-context.js';
import { buildRuntimeFetchOptions } from '../../../utils/runtimeFetchOptions.js';
import type { OpenAIRuntimeFetchOptions } from '../../../utils/runtimeFetchOptions.js';
import {
  buildDashScopeSourceConfig,
  QWENCLOUD_MAAS_HOSTS,
} from '../../dashscope-source-config.js';

// 【補足】このファイルの役割: ./dashscope.ts（DashScopeOpenAICompatibleProvider）と
// selectDashScopeThinkingKnob() のテスト。DashScope は Qwen Code の既定の接続先で、
// ../index.ts の determineProvider() が最優先で選ぶ最も多機能なプロバイダー。主な検証対象:
// 1. isDashScopeProvider(): Qwen OAuth / 公式・地域別・Coding Plan・Token Plan・MaaS・社内ゲートウェイ・
//    QwenCloud などのホスト判定と、なりすましホストの拒否（./dashscope-detection.ts）
// 2. buildHeaders() / buildClient(): X-DashScope-* ヘッダー、QwenCloud の出所属性（source attribution）
//    ヘッダー、セッション ID 注入、タイムアウト既定値
// 3. buildMetadata() と、metadata を送ってよいモデルかの判定（qwen 系のみ。第三者モデルでは 400 になるため）
// 4. 思考ノブ（enable_thinking / reasoning_effort / thinking_budget）の優先順位解決と衝突ノブの削除
// 5. プロンプトキャッシュ用 cache_control マーカーの配置（system・最新メッセージ・再添付境界、issue #11627）
// 6. glm 系のツール無しリクエストでの content 平坦化、出力トークン上限、preserve_thinking、tool_stream
// 呼び出し元: ../pipeline.ts（buildRequest に reattachBlockCount を渡す）、
// ../../../qwen/qwenContentGenerator.ts（Qwen OAuth 用に直接生成）など。

// 【補足】デバッグロガーのモック。警告（衝突ノブの削除、努力度の丸め）やデバッグログ（社内オリジン経由の
// 有効化など）の内容・回数を検証するために使う。vi.hoisted() で vi.mock より先に生成する。
const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));

// 【補足】OpenAI SDK をモックし、コンストラクターに渡された設定（config）を保持するオブジェクトを返す。
// buildClient() が渡した設定の検証と、ラップされた fetch（client.config.fetch）の直接呼び出しに使う。
vi.mock('openai', () => ({
  default: vi.fn().mockImplementation((config) => ({
    config,
    chat: {
      completions: {
        create: vi.fn(),
      },
    },
  })),
}));

vi.mock('../../../utils/runtimeFetchOptions.js', () => ({
  buildRuntimeFetchOptions: vi.fn(),
}));

// 【補足】テスト用の型・定数・小さなヘルパー群:
// - Wire: 送信ボディ（wire）を任意のキーで読むための型。SDK の型に無い DashScope 独自フィールドも検査できる
// - META: 期待される metadata（セッション ID とプロンプト ID）
// - EPHEMERAL / cachedText: キャッシュブレークポイント付きテキストパートの期待値
// - txt / img: テキスト・画像パートを作る
// - tier: `{ reasoning: { effort } }`（/effort 設定やリクエストの推論努力度）を作る
// - DASHSCOPE_HEADERS: Qwen OAuth 時の期待ヘッダー一式
// - sampling: 変更されずに通るべきサンプリング系パラメータ
type Wire = Record<string, unknown>;
type Part = OpenAI.Chat.ChatCompletionContentPart;

const META = { sessionId: 'test-session-id', promptId: 'test-prompt-id' };
const EPHEMERAL = { type: 'ephemeral' };
const txt = (text: string) => ({ type: 'text' as const, text });
const cachedText = (text: string) => ({
  ...txt(text),
  cache_control: EPHEMERAL,
});
const img = (url: string) => ({
  type: 'image_url' as const,
  image_url: { url },
});
const tier = (effort: ReasoningEffort) => ({ reasoning: { effort } });
const ua = (version: string) =>
  `QwenCode/${version} (${process.platform}; ${process.arch})`;
const DASHSCOPE_HEADERS = {
  'User-Agent': ua('1.0.0'),
  'X-DashScope-CacheControl': 'enable',
  'X-DashScope-UserAgent': ua('1.0.0'),
  'X-DashScope-AuthType': AuthType.QWEN_OAUTH,
};
const sampling = () => ({
  temperature: 0.8,
  top_p: 0.9,
  frequency_penalty: 0.1,
  presence_penalty: 0.2,
  stop: ['END'],
  user: 'test-user',
});
// One expect per listed wire field.
// 列挙した送信フィールドごとに 1 つずつ expect する。
// 【補足】期待値に undefined を書けば「そのフィールドが送られない」ことの検証になる。
const expectWire = (result: Wire, fields: Wire) => {
  for (const [key, value] of Object.entries(fields)) {
    expect(result[key]).toEqual(value);
  }
};
// 【補足】衝突する思考ノブを削除したときの警告ログ（どのモデル・どの effort で・何を削除したか）を検証する。
const expectDropped = (
  model: string,
  reasoningEffort: string | undefined,
  dropped: string[],
) =>
  expect(mockDebugLogger.warn).toHaveBeenCalledWith(
    'DashScope: dropped conflicting thinking knobs',
    { model, reasoningEffort, dropped },
  );

describe('DashScopeOpenAICompatibleProvider', () => {
  let provider: DashScopeOpenAICompatibleProvider;
  let mockContentGeneratorConfig: ContentGeneratorConfig;
  let mockCliConfig: Config;

  // A fresh provider over the default config plus overrides.
  // 既定設定に上書き分を重ねた新しいプロバイダーを作る。
  const gen = (
    cfg: Partial<ContentGeneratorConfig> = {},
    cli = mockCliConfig,
  ) =>
    new DashScopeOpenAICompatibleProvider(
      { ...mockContentGeneratorConfig, ...cfg } as ContentGeneratorConfig,
      cli,
    );
  // One buildRequest on the shared provider with a hand-built request.
  // 共有プロバイダーで、手組みのリクエストに対して buildRequest を 1 回呼ぶ。
  // 【補足】第 3 引数 reattachBlockCount は、最後のメッセージ末尾の「再添付（毎回作り直される）ブロック数」。
  const send = (
    messages: OpenAI.Chat.ChatCompletionMessageParam[],
    extra: Wire = {},
    reattachBlockCount?: number,
  ) =>
    provider.buildRequest(
      {
        model: 'qwen-max',
        messages,
        ...extra,
      } as OpenAI.Chat.ChatCompletionCreateParams,
      'test-prompt-id',
      reattachBlockCount,
    );

  // 【補足】各テスト前: モック履歴と vi.stubEnv で差し替えた環境変数を元に戻し、
  // DashScope 国内エンドポイント + Qwen OAuth + qwen-max の既定設定でプロバイダーを作り直す。
  // Config モックの getContentGeneratorConfig はセッション全体の設定（キャッシュ制御 ON）を返す。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    const mockedBuildRuntimeFetchOptions =
      buildRuntimeFetchOptions as unknown as MockedFunction<
        (sdkType: 'openai', proxyUrl?: string) => OpenAIRuntimeFetchOptions
      >;
    mockedBuildRuntimeFetchOptions.mockReturnValue(undefined);

    mockContentGeneratorConfig = {
      apiKey: 'test-api-key',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      timeout: 60000,
      maxRetries: 2,
      model: 'qwen-max',
      authType: AuthType.QWEN_OAUTH,
    } as ContentGeneratorConfig;

    mockCliConfig = {
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        enableCacheControl: true,
      }),
      getProxy: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;

    provider = new DashScopeOpenAICompatibleProvider(
      mockContentGeneratorConfig,
      mockCliConfig,
    );
  });

  describe('constructor', () => {
    it('should initialize with provided configs', () => {
      expect(provider).toBeInstanceOf(DashScopeOpenAICompatibleProvider);
    });
  });

  // 【補足】qwen4-max 固有の挙動: 宣言された段階の努力度をそのまま送ることと、
  // キャッシュマーカーの ttl（保持期間）指定。
  describe('qwen4-max', () => {
    const qwen4Capability = {
      capabilities: {
        reasoning: {
          thinking: true,
          efforts: ['low', 'high', 'xhigh'],
          defaultEffort: 'high',
          disableField: 'reasoning_effort',
        },
      },
    };
    const systemUser = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
    ] as OpenAI.Chat.ChatCompletionMessageParam[];
    // 【補足】先頭メッセージ（system）の先頭ブロックに付いた cache_control を取り出す。
    const firstBlockCacheControl = (result: Wire) =>
      (
        (
          result['messages'] as Array<{
            content: Array<{ cache_control?: unknown }>;
          }>
        )[0].content[0] as { cache_control?: unknown }
      ).cache_control;

    // 【補足】モデル設定が宣言する段階（low/high/xhigh）に含まれる 'xhigh' は丸めずにそのまま送る。
    it('ships a legal native tier verbatim', () => {
      mockCliConfig.getResolvedModelConfig = vi
        .fn()
        .mockReturnValue(qwen4Capability);
      const p = gen({
        model: 'qwen4-max',
        authType: AuthType.USE_OPENAI,
        reasoning: { effort: 'xhigh' },
      });
      const result = p.buildRequest(
        {
          model: 'qwen4-max',
          messages: [{ role: 'user', content: 'hi' }],
        } as OpenAI.Chat.ChatCompletionCreateParams,
        'test-prompt-id',
      ) as unknown as Wire;
      expect(result['reasoning_effort']).toBe('xhigh');
    });

    // 【補足】設定 cacheRetention: '1h' なら qwen4 のキャッシュマーカーに ttl: '1h' を付ける。
    it('stamps ttl 1h on cache breakpoints when cacheRetention is 1h', () => {
      const p = gen({ model: 'qwen4-max', cacheRetention: '1h' });
      const result = p.buildRequest(
        {
          model: 'qwen4-max',
          messages: systemUser,
        } as OpenAI.Chat.ChatCompletionCreateParams,
        'test-prompt-id',
      ) as unknown as Wire;
      expect(firstBlockCacheControl(result)).toEqual({
        type: 'ephemeral',
        ttl: '1h',
      });
    });

    // 【補足】未設定なら ttl を付けない（仕様上の既定は 5 分）。
    it('omits ttl by default (5m spec default)', () => {
      const p = gen({ model: 'qwen4-max' });
      const result = p.buildRequest(
        {
          model: 'qwen4-max',
          messages: systemUser,
        } as OpenAI.Chat.ChatCompletionCreateParams,
        'test-prompt-id',
      ) as unknown as Wire;
      expect(firstBlockCacheControl(result)).toEqual({ type: 'ephemeral' });
    });

    // 【補足】ttl を受け付けるのは qwen4 のみ。qwen3.8-max では 1h 設定でも ttl を付けない。
    it('does not stamp ttl on qwen3.8-max even with cacheRetention 1h', () => {
      const p = gen({ model: 'qwen3.8-max', cacheRetention: '1h' });
      const result = p.buildRequest(
        {
          model: 'qwen3.8-max',
          messages: systemUser,
        } as OpenAI.Chat.ChatCompletionCreateParams,
        'test-prompt-id',
      ) as unknown as Wire;
      expect(firstBlockCacheControl(result)).toEqual({ type: 'ephemeral' });
    });
  });

  // 【補足】ユーザー設定で段階式の推論能力を宣言した独自モデル（qwen-custom-tiered）で、
  // extra_body の思考ノブがどう送信形式に解決されるかを [extra_body, 期待値] で検証する。
  // - thinking_budget はそのまま / enable_thinking:false → reasoning_effort:'none'
  // - enable_thinking:true → 設定の effort（low）/ effort と budget の同時指定 → effort を優先
  // また能力の解決が「リクエストのモデル名」で行われること（toHaveBeenCalledWith）、
  // 宣言に無い段階（high）は送らないことも確認する。
  it.each([
    [{ thinking_budget: 4096 }, { thinking_budget: 4096 }],
    [{ enable_thinking: false }, { reasoning_effort: 'none' }],
    [{ enable_thinking: true }, { reasoning_effort: 'low' }],
    [
      { reasoning_effort: 'medium', thinking_budget: 4096 },
      { reasoning_effort: 'medium' },
    ],
  ])(
    'honors configured tiered protocols with extra_body %j',
    (extraBody, expected) => {
      const model = 'qwen-custom-tiered';
      const getResolvedModelConfig = vi.fn().mockReturnValue({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['low', 'medium', 'xhigh'],
            defaultEffort: 'xhigh',
            disableField: 'reasoning_effort',
          },
        },
      });
      mockCliConfig.getResolvedModelConfig = getResolvedModelConfig;
      mockContentGeneratorConfig.authType = AuthType.USE_OPENAI;
      mockContentGeneratorConfig.model = 'qwen-configured-main';
      mockContentGeneratorConfig.reasoning = { effort: 'low' };
      mockContentGeneratorConfig.extra_body = extraBody;
      const wire = provider.buildRequest(
        { model, messages: [] },
        'test',
      ) as unknown as Wire;
      expect({
        enable_thinking: wire['enable_thinking'],
        reasoning_effort: wire['reasoning_effort'],
        thinking_budget: wire['thinking_budget'],
      }).toEqual({
        enable_thinking: undefined,
        reasoning_effort: undefined,
        thinking_budget: undefined,
        ...expected,
      });
      expect(getResolvedModelConfig).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        model,
        mockContentGeneratorConfig.baseUrl,
      );
      mockContentGeneratorConfig.reasoning = { effort: 'high' };
      mockContentGeneratorConfig.extra_body = undefined;
      const invalid = provider.buildRequest(
        { model, messages: [] },
        'test',
      ) as unknown as Wire;
      expect(invalid['reasoning_effort']).toBeUndefined();
    },
  );

  // 【補足】content にだけ漏れた思考タグの検出を有効にする応答解析オプションを返すこと。
  it('enables content-only thinking-tag leak detection', () => {
    expect(provider.getResponseParsingOptions()).toEqual({
      contentOnlyThinkingTagLeaks: true,
    });
  });

  // 【補足】DashScope プロバイダーとして扱うかの判定テスト群。
  // isDashScope: 認証方式（既定は API キー方式）と baseUrl から判定する。
  // withProxy: 環境変数 DASHSCOPE_PROXY_BASE_URL を vi.stubEnv で設定した状態で判定する
  // （ユーザー独自のプロキシ URL を DashScope として扱う仕組み）。
  describe('isDashScopeProvider', () => {
    const isDashScope = (baseUrl: string, authType = AuthType.USE_OPENAI) =>
      DashScopeOpenAICompatibleProvider.isDashScopeProvider({
        authType,
        baseUrl,
      } as ContentGeneratorConfig);
    const withProxy = (baseUrl: string) => {
      vi.stubEnv(
        'DASHSCOPE_PROXY_BASE_URL',
        'https://your-proxy.com/dashscope',
      );
      return isDashScope(baseUrl);
    };
    const PROXY_MISMATCH =
      'DASHSCOPE_PROXY_BASE_URL is configured but the request baseUrl does not match';
    const INTERNAL_ORIGIN_LOG =
      'DashScope provider activated via internal origin: gateway.alibaba-inc.com';

    // 【補足】Qwen OAuth 認証なら baseUrl に関係なく常に DashScope 扱い。
    it('should return true for QWEN_OAUTH auth type', () => {
      expect(
        isDashScope('https://api.openai.com/v1', AuthType.QWEN_OAUTH),
      ).toBe(true);
    });

    // 【補足】DashScope として認識すべき URL の一覧: 国内/国際/米国リージョン、Coding Plan、Token Plan、
    // Model Studio のワークスペース専用・トライアル URL、社内（aliyun-inc / alibaba-inc）ゲートウェイ、
    // ポート付き URL、alicloudapi.com、QwenCloud の MaaS / Token Plan。
    it.each([
      [
        'should return true for DashScope domestic URL',
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ],
      [
        'should return true for DashScope international URL',
        'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      ],
      [
        'should return true for DashScope US regional URL',
        'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
      ],
      [
        'should return true for DashScope coding plan URL',
        'https://coding.dashscope.aliyuncs.com/v1',
      ],
      [
        'should return true for DashScope international coding plan URL',
        'https://coding-intl.dashscope-intl.aliyuncs.com/v1',
      ],
      [
        'should return true for Token Plan URL',
        'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      ],
      [
        'should return true for Model Studio workspace-dedicated URL',
        'https://llm-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      ],
      [
        'should return true for international workspace-dedicated URL',
        'https://llm-abc123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
      ],
      [
        'should return true for Model Studio trial URL',
        'https://trial.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      ],
      [
        'should return true for internal aliyun-inc.com subdomain',
        'https://model-gateway.aliyun-inc.com/dashscope/v1',
      ],
      [
        'should return true for multi-level internal subdomain',
        'https://a.b.alibaba-inc.com/dashscope/v1',
      ],
      [
        'should return true for port-bearing internal URL',
        'https://gateway.alibaba-inc.com:8443/dashscope/v1',
      ],
      [
        'should return true for port-bearing alicloudapi.com URL',
        'https://gateway.alicloudapi.com:8443/v1',
      ],
      [
        'should return true for QwenCloud China MaaS URL',
        'https://maas.qianwenaiapi.com/compatible-mode/v1',
      ],
      [
        'should return true for QwenCloud International MaaS URL',
        'https://maas.qwencloudapi.com/compatible-mode/v1',
      ],
      [
        'should return true for QwenCloud Token Plan URL',
        'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      ],
      [
        'should return true for QwenCloud Global Token Plan URL',
        'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
      ],
    ])('%s', (_title, baseUrl) => {
      expect(isDashScope(baseUrl)).toBe(true);
    });

    // 【補足】認識してはいけない URL: サブドメインの無い裸ドメイン、パスに含むだけのもの、
    // ドット区切り無しのサフィックス一致（notdashscope...）、URL として不正な文字列。
    it.each([
      [
        'should return false for bare alicloudapi.com domain',
        'https://alicloudapi.com/v1',
      ],
      [
        'should return false for bare alibaba-inc.com domain',
        'https://alibaba-inc.com/v1',
      ],
      [
        'should return false for bare aliyun-inc.com domain',
        'https://aliyun-inc.com/v1',
      ],
      [
        'should return false when the dashscope domain only appears in the URL path',
        'https://evil.example.com/dashscope.aliyuncs.com/v1',
      ],
      [
        'should return false for a domain that only ends with dashscope.aliyuncs.com as a suffix without a dot',
        'https://notdashscope.aliyuncs.com/v1',
      ],
      ['should return false for an unparseable baseUrl', 'not a url'],
    ])('%s', (_title, baseUrl) => {
      expect(isDashScope(baseUrl)).toBe(false);
    });

    // 【補足】社内ドメイン経由で有効化した場合は、その旨をデバッグログに残すこと（原因調査用）。
    it('should return true for internal alibaba-inc.com subdomain', () => {
      expect(isDashScope('https://gateway.alibaba-inc.com/dashscope/v1')).toBe(
        true,
      );
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(INTERNAL_ORIGIN_LOG);
    });

    // 【補足】alicloudapi.com（API Gateway）のサブドメインも DashScope 扱いし、デバッグログを出す。
    it('should return true for alicloudapi.com subdomain', () => {
      expect(isDashScope('https://api-id.cn-hangzhou.alicloudapi.com/v1')).toBe(
        true,
      );
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'DashScope provider activated via alicloudapi origin: api-id.cn-hangzhou.alicloudapi.com',
      );
    });

    // 【補足】紛らわしいドメイン（先頭に文字が付く・後ろに .evil.com が続く・パスに含む等）を
    // すべて拒否すること。DashScope 扱いになると独自ヘッダーや metadata が第三者に送られるため、
    // なりすましへの耐性が重要。
    it('should return false for lookalike internal domains without dot boundary', () => {
      [
        'https://notalibaba-inc.com/v1',
        'https://notaliyun-inc.com/v1',
        'https://alibaba-inc.com.evil.com/v1',
        'https://aliyun-inc.com.evil.com/v1',
        'https://maas.aliyuncs.com/v1',
        'https://notmaas.aliyuncs.com/v1',
        'https://token-plan.cn-beijing.maas.aliyuncs.com.evil.com/v1',
        'https://evil.example.com/llm-abc123.cn-beijing.maas.aliyuncs.com/v1',
        'https://notalicloudapi.com/v1',
        'https://alicloudapi.com.evil.com/v1',
        'https://notmaas.qianwenaiapi.com/v1',
        'https://maas.qianwenaiapi.com.evil.com/v1',
        'https://maas.qwencloudapi.com.evil.com/v1',
        'https://notmaas.qwencloudapi.com/v1',
        'https://token-plan.maas.qwencloudapi.com.evil.com/v1',
      ].forEach((baseUrl) => {
        expect(isDashScope(baseUrl)).toBe(false);
      });
    });

    // Admission and attribution read the same host list but apply different
    // rules: admission suffix-matches (any MaaS subdomain is served as
    // DashScope), attribution exact-matches only the bare and `token-plan.`
    // forms. That split is deliberate — see the "Exact host match" bullet in
    // docs/design/qwencloud-source-attribution.md — and its cost is that a new
    // MaaS subdomain is routed as QwenCloud while going unattributed. Pinned on
    // both sides so widening either one has to be a conscious edit.
    //
    // 日本語
    // 受け入れ（admission: DashScope プロバイダーとして扱うか）と出所属性付け（attribution:
    // X-DashScope-Source-Config ヘッダーを付けるか）は同じホスト一覧を読むが、適用するルールが異なる。
    // 受け入れはサフィックス一致（任意の MaaS サブドメインを DashScope として扱う）、属性付けは
    // 裸のホストと `token-plan.` 形式だけの完全一致。この分離は意図的なもので
    // （docs/design/qwencloud-source-attribution.md の "Exact host match" の項を参照）、その代償として
    // 新しい MaaS サブドメインは QwenCloud として経路付けされつつ属性付けはされない。
    // どちらかを広げるときは意識的な修正になるよう、両側をテストで固定している。
    // 【補足】このテストは既知ホストすべてで「受け入れ・属性付けの両方が成立する」ことを確認する。
    it('admits every known QwenCloud host and its Token Plan form, and attributes both', () => {
      for (const host of QWENCLOUD_MAAS_HOSTS) {
        for (const baseUrl of [
          `https://${host}/compatible-mode/v1`,
          `https://token-plan.${host}/compatible-mode/v1`,
        ]) {
          expect(isDashScope(baseUrl)).toBe(true);
          expect(buildDashScopeSourceConfig(baseUrl)).toBeDefined();
        }
      }
    });

    // 【補足】上記の代償側: 未知の MaaS サブドメインは受け入れられるが、属性付けはされない（undefined）。
    it('admits a MaaS subdomain that attribution deliberately leaves unattributed', () => {
      const unattributed = 'https://other.maas.qwencloudapi.com/v1';
      expect(isDashScope(unattributed)).toBe(true);
      expect(buildDashScopeSourceConfig(unattributed)).toBeUndefined();
    });

    // 【補足】OpenAI / Anthropic / OpenRouter など無関係なプロバイダーは対象外。
    it('should return false for non-DashScope configurations', () => {
      [
        'https://api.openai.com/v1',
        'https://api.anthropic.com/v1',
        'https://openrouter.ai/api/v1',
      ].forEach((baseUrl) => {
        expect(isDashScope(baseUrl)).toBe(false);
      });
    });

    // 【補足】DASHSCOPE_PROXY_BASE_URL と baseUrl が一致すれば DashScope 扱い（末尾スラッシュの有無は無視）、
    // 一致しなければ対象外。
    it.each([
      [
        'should return true when baseUrl matches DASHSCOPE_PROXY_BASE_URL',
        'https://your-proxy.com/dashscope',
        true,
      ],
      [
        'should return false when baseUrl does not match DASHSCOPE_PROXY_BASE_URL',
        'https://other-proxy.com/dashscope',
        false,
      ],
      [
        'should return true when baseUrl matches DASHSCOPE_PROXY_BASE_URL with trailing slash',
        'https://your-proxy.com/dashscope/',
        true,
      ],
    ])('%s', (_title, baseUrl, expected) => {
      expect(withProxy(baseUrl)).toBe(expected);
    });

    // 【補足】プロキシ設定があるのに baseUrl が一致しない場合、設定ミスに気付けるようデバッグログを出す。
    it('should debug log when baseUrl does not match DASHSCOPE_PROXY_BASE_URL', () => {
      expect(withProxy('https://other-proxy.com/dashscope')).toBe(false);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        expect.stringContaining(PROXY_MISMATCH),
      );
    });

    // 【補足】プロキシ設定があっても社内ドメインなら DashScope 扱いになるので、
    // 誤解を招く「プロキシ不一致」ログではなく「社内オリジン経由」のログを出す。
    it('should log internal-origin activation instead of proxy mismatch for internal domains', () => {
      expect(withProxy('https://gateway.alibaba-inc.com/dashscope/v1')).toBe(
        true,
      );
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(INTERNAL_ORIGIN_LOG);
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining(PROXY_MISMATCH),
      );
    });
  });

  // Guards the full acceptance path end-to-end: an alicloudapi.com base URL
  // must route through the DashScope provider so buildRequest injects the
  // session-tracking metadata into the request body.
  //
  // 日本語
  // 受け入れ経路全体をエンドツーエンドで守る: alicloudapi.com のベース URL は DashScope
  // プロバイダーを経由しなければならず、その結果 buildRequest がリクエストボディに
  // セッション追跡用の metadata を注入する。
  describe('determineProvider routing for alicloudapi.com', () => {
    const alicloudapiConfig = {
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://api-id.cn-hangzhou.alicloudapi.com/v1',
      model: 'qwen-max',
    } as ContentGeneratorConfig;

    it('routes alicloudapi.com base URLs to the DashScope provider', () => {
      expect(
        determineProvider(alicloudapiConfig, mockCliConfig),
      ).toBeInstanceOf(DashScopeOpenAICompatibleProvider);
    });

    it('injects session-tracking metadata into the request body', () => {
      const routed = determineProvider(
        alicloudapiConfig,
        mockCliConfig,
      ) as DashScopeOpenAICompatibleProvider;
      const result = routed.buildRequest(
        { model: 'qwen-max', messages: [{ role: 'user', content: 'Hello!' }] },
        'test-prompt-id',
      );
      expect(result.metadata).toEqual(META);
    });
  });

  // 【補足】DashScope 用 HTTP ヘッダーの検証。
  // omniHeaders: Config の isOmniEnabled（オムニモーダル機能の有効/無効）を差し替えてヘッダーを作る。
  describe('buildHeaders', () => {
    const omniHeaders = (enabled: boolean) =>
      new DashScopeOpenAICompatibleProvider(mockContentGeneratorConfig, {
        ...mockCliConfig,
        isOmniEnabled: vi.fn().mockReturnValue(enabled),
      } as unknown as Config).buildHeaders();

    // 【補足】User-Agent に加え、キャッシュ有効化・DashScope 用 UA・認証方式の X-DashScope-* ヘッダーが付く。
    it('should build DashScope-specific headers', () => {
      expect(provider.buildHeaders()).toEqual(DASHSCOPE_HEADERS);
    });

    // 【補足】customHeaders は既定ヘッダーとマージされ、X-DashScope-CacheControl のような既定値も上書きできる。
    it('should merge custom headers with DashScope defaults', () => {
      const headers = gen({
        customHeaders: {
          'X-Custom': '1',
          'X-DashScope-CacheControl': 'disable',
        },
      }).buildHeaders();

      expect(headers['User-Agent']).toContain('QwenCode/1.0.0');
      expect(headers['X-DashScope-UserAgent']).toContain('QwenCode/1.0.0');
      expect(headers['X-DashScope-AuthType']).toBe(AuthType.QWEN_OAUTH);
      expect(headers['X-Custom']).toBe('1');
      expect(headers['X-DashScope-CacheControl']).toBe('disable');
    });

    // 【補足】CLI バージョン不明時は両方の UA ヘッダーに "unknown" を埋め込む。
    it('should handle unknown CLI version', () => {
      vi.mocked(mockCliConfig.getCliVersion).mockReturnValue(undefined);
      const headers = provider.buildHeaders();
      expect(headers['User-Agent']).toBe(ua('unknown'));
      expect(headers['X-DashScope-UserAgent']).toBe(ua('unknown'));
    });

    // 【補足】オムニ機能が有効なら X-DashScope-OssResourceResolve: enable を付け、無効なら付けない
    // （【推測】OSS にアップロードしたメディアの参照をサーバー側で解決させるためのヘッダー）。
    it('should add the OssResourceResolve header when omni is enabled', () => {
      expect(omniHeaders(true)['X-DashScope-OssResourceResolve']).toBe(
        'enable',
      );
    });

    it('should omit the OssResourceResolve header when omni is disabled', () => {
      expect(omniHeaders(false)).not.toHaveProperty(
        'X-DashScope-OssResourceResolve',
      );
    });

    // 【補足】QwenCloud MaaS 宛てでは、実行チャネル（CLI / managed / desktop）に応じた出所属性ヘッダー
    // X-DashScope-Source-Config を付ける。ユーザーが同名ヘッダー（大文字小文字違い）を customHeaders に
    // 書いていても、それは取り除かれ、こちらの値で置き換えられる（他の customHeaders は残る）。
    it.each([
      [undefined, 'qwen-code-cli'],
      ['CLI', 'qwen-code-cli'],
      ['managed', 'qwen-code-cli'],
      ['desktop', 'qwen-code-desktop'],
    ])(
      'attributes channel %s over a conflicting custom header',
      (channel, t1) => {
        const headers = gen(
          {
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://maas.qwencloudapi.com/compatible-mode/v1',
            customHeaders: {
              'x-dashscope-source-config': 'user',
              'X-Custom': '1',
            },
          },
          { ...mockCliConfig, getChannel: () => channel } as Config,
        ).buildHeaders();

        expect(headers['X-DashScope-Source-Config']).toBe(
          JSON.stringify({
            channel: 'qwencloud-inner-agents',
            source: 'model',
            tags: { t1, t2: 'payg' },
          }),
        );
        expect(headers).not.toHaveProperty('x-dashscope-source-config');
        expect(headers['X-Custom']).toBe('1');
      },
    );

    it.each([
      [
        'Bailian',
        AuthType.USE_OPENAI,
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ],
      // The registry's Qwen OAuth baseUrl; the real endpoint is swapped in at
      // runtime from the OAuth credentials and is never a QwenCloud host.
      // レジストリ上の Qwen OAuth の baseUrl。実際のエンドポイントは実行時に OAuth 認証情報から
      // 差し替えられ、QwenCloud のホストになることはない。
      // 【補足】Bailian（DashScope 公式）や Qwen OAuth の通信には出所属性ヘッダーを付けない。
      ['Qwen OAuth', AuthType.QWEN_OAUTH, 'DYNAMIC_QWEN_OAUTH_BASE_URL'],
    ])('should not attribute %s requests', (_name, authType, baseUrl) => {
      expect(gen({ authType, baseUrl }).buildHeaders()).not.toHaveProperty(
        'X-DashScope-Source-Config',
      );
    });
  });

  // 【補足】OpenAI SDK クライアント生成の検証（基本は ./default.test.ts と同じ観点で、ヘッダーが DashScope 用）。
  describe('buildClient', () => {
    it('should create OpenAI client with DashScope configuration', () => {
      const client = provider.buildClient();

      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'test-api-key',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          timeout: 60000,
          maxRetries: 2,
          defaultHeaders: DASHSCOPE_HEADERS,
          fetch: expect.any(Function),
        }),
      );
      expect(client).toBeDefined();
    });

    // 【補足】SDK に渡す fetch ラッパーが、許可リストのゲートウェイ宛てに session_id ヘッダーを付けること。
    it('installs session ID injection on the runtime fetch', async () => {
      const runtimeFetch = vi.fn(
        async (_input: string | URL | Request, _init?: RequestInit) =>
          new Response(),
      );
      vi.mocked(buildRuntimeFetchOptions).mockReturnValue({
        fetch: runtimeFetch,
      });

      const client = provider.buildClient() as unknown as {
        config: { fetch: typeof fetch };
      };
      await client.config.fetch(
        'https://routify-pub.alibaba-inc.com/protocol/openai/v1',
      );

      const headers = new Headers(runtimeFetch.mock.calls[0][1]?.headers);
      expect(headers.get('session_id')).toBe('test-session-id');
    });

    it('should use default timeout and maxRetries when not provided', () => {
      mockContentGeneratorConfig.timeout = undefined;
      mockContentGeneratorConfig.maxRetries = undefined;
      provider.buildClient();
      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'test-api-key',
          baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          timeout: DEFAULT_TIMEOUT,
          maxRetries: DEFAULT_MAX_RETRIES,
          defaultHeaders: expect.any(Object),
        }),
      );
    });

    it('should disable the timeout when configured to 0', () => {
      mockContentGeneratorConfig.timeout = 0;
      provider.buildClient();
      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({ timeout: DISABLED_REQUEST_TIMEOUT_MS }),
      );
    });

    // The attribution value is first-party: the user's entry is replaced before
    // the request is built, so their value can never reach the wire. The
    // dynamic-header warning says it "will not be sent" and offers a switch
    // that cannot help, which describes the wrong thing (#15107 item 2).
    //
    // 日本語
    // 属性付けの値はファーストパーティ（こちらが決める値）であり、ユーザーの設定値はリクエスト構築前に
    // 置き換えられるため、ユーザーの値が送信されることは決してない。動的ヘッダーの警告は
    // 「送信されない」と述べ、役に立たない切り替えスイッチを案内するため、誤った事柄を説明してしまう
    // （#15107 の項目 2）。
    // 【補足】`${session_id}` プレースホルダーを予約済みの属性ヘッダーに書いても console.warn しないこと。
    // vi.spyOn(console, 'warn').mockImplementation(...) で警告出力を捕捉しつつ画面には出さない。
    it('does not warn about a placeholder in the reserved attribution header', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cli = {
        ...mockCliConfig,
        getChannel: () => 'CLI',
        getOutboundAllowDynamicHeaderValues: () => false,
      } as unknown as Config;

      gen(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://maas.qwencloudapi.com/compatible-mode/v1',
          customHeaders: { 'x-dashscope-source-config': '${session_id}' },
        },
        cli,
      ).buildClient();

      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    // 【補足】対比: それ以外のカスタムヘッダーのプレースホルダーは、動的ヘッダー値が許可されていなければ
    // 従来どおり 1 回警告し、メッセージにヘッダー名を含める。
    it('still warns about a placeholder in any other custom header', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cli = {
        ...mockCliConfig,
        getChannel: () => 'CLI',
        getOutboundAllowDynamicHeaderValues: () => false,
      } as unknown as Config;

      gen(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://maas.qwencloudapi.com/compatible-mode/v1',
          customHeaders: { 'X-Trace-Id': '${session_id}' },
        },
        cli,
      ).buildClient();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('X-Trace-Id');
      warn.mockRestore();
    });
  });

  // 【補足】リクエストボディの metadata（セッション追跡用）の組み立て。
  describe('buildMetadata', () => {
    it('should build metadata with session and prompt IDs', () => {
      expect(provider.buildMetadata('test-prompt-id')).toEqual({
        metadata: META,
      });
    });

    it('should handle missing session ID', () => {
      // Remove the method entirely (optional chaining yields undefined).
      // メソッド自体を削除する（オプショナルチェーンにより undefined になる）。
      delete (mockCliConfig as unknown as Record<string, unknown>)[
        'getSessionId'
      ];
      expect(provider.buildMetadata('test-prompt-id')).toEqual({
        metadata: { sessionId: undefined, promptId: 'test-prompt-id' },
      });
    });

    // 【補足】Config.getChannel() が返す実行チャネル（例: managed）を metadata.channel に含める。
    it('passes the resolved runtime channel through to metadata.channel', () => {
      const managedProvider = gen({}, {
        ...mockCliConfig,
        getChannel: () => 'managed',
      } as Config);
      expect(managedProvider.buildMetadata('test-prompt-id')).toEqual({
        metadata: { ...META, channel: 'managed' },
      });
    });
  });

  describe('buildRequest', () => {
    const baseRequest: OpenAI.Chat.ChatCompletionCreateParams = {
      model: 'qwen-max',
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Hello!' },
      ],
      temperature: 0.7,
    };
    // baseRequest plus overrides through the given provider.
    // baseRequest に上書き分を重ね、指定したプロバイダーで buildRequest する。
    const build = (
      p: DashScopeOpenAICompatibleProvider,
      req: object = {},
      promptId = 'test-prompt-id',
    ) =>
      p.buildRequest(
        { ...baseRequest, ...req } as OpenAI.Chat.ChatCompletionCreateParams,
        promptId,
      ) as unknown as Wire;
    const wire = (
      cfg?: Partial<ContentGeneratorConfig>,
      req?: object,
      cli?: Config,
    ) => build(gen(cfg, cli), req);
    // Same model on the config and the request.
    // 設定とリクエストで同じモデルを使う。
    // 【補足】wire(cfg, req, cli) は設定上書き cfg でプロバイダーを作って送信ボディを返す。
    // wireM(model, cfg, req) はその上で設定・リクエストの両方に同じ model を入れる。
    // cfg 側の `tier(...)` は /effort 設定、req 側は samplingParams 等のリクエストレベルの値に相当する。
    const wireM = (
      model: string,
      cfg: Partial<ContentGeneratorConfig> = {},
      req: object = {},
    ) => wire({ model, ...cfg }, { model, ...req });
    // 【補足】セッション全体の設定（getContentGeneratorConfig）だけを差し替えた Config を作る。
    const sessionCli = (session: object) =>
      ({
        ...mockCliConfig,
        getContentGeneratorConfig: () => session,
      }) as unknown as Config;

    // DashScope is an aggregating gateway. `metadata` is a platform-private
    // tracing object that only its own inference path understands; forwarded to a
    // third-party vendor backend that types `metadata` as a string it fails to
    // deserialize and the request comes back as a flat 400, which made those
    // models unusable through Qwen Code entirely.
    //
    // 日本語
    // DashScope は集約型のゲートウェイである。`metadata` はプラットフォーム非公開の追跡用オブジェクトで、
    // DashScope 自身の推論経路しか理解しない。第三者ベンダーのバックエンドに転送されると、
    // そちらは `metadata` を文字列型として扱うためデシリアライズに失敗し、リクエストは単純な 400 で返る。
    // これにより、それらのモデルは Qwen Code から一切使えなくなっていた。
    // 【補足】qwen 系（qwen-max / qwen3.8-max / coder-model）には metadata を送ること。
    it.each([['qwen-max'], ['qwen3.8-max'], ['coder-model']] as const)(
      'ships metadata for the qwen-family model %s',
      (model) => {
        expect(build(provider, { model })['metadata']).toEqual(META);
      },
    );

    // 【補足】第三者モデル（GLM / DeepSeek / Kimi）では metadata を省く。
    it.each([
      ['ZHIPU/GLM-5.3-Flash'],
      ['deepseek-v4-pro'],
      ['moonshot/kimi-k3'],
    ] as const)('omits metadata for the non-qwen model %s', (model) => {
      const result = build(provider, { model });
      expect(result['metadata']).toBeUndefined();
      // The gate is metadata-only: everything else the provider ships is untouched.
      // この判定は metadata だけに作用する: プロバイダーが送るそれ以外のものには影響しない。
      expect(result['messages']).toBeDefined();
      expect(result['preserve_thinking']).toBe(true);
    });

    it.each([['ZHIPU/GLM-5.3-Flash'], ['glm-5.2']] as const)(
      'sends metadata for the non-qwen model %s when enableRequestMetadata is true',
      (model) => {
        // The client cannot tell a forwarded request from one DashScope serves
        // itself, so an operator whose first-party non-qwen sessions still need
        // sessionId/promptId correlation can force the field back on.
        // クライアント側からは、転送されるリクエストと DashScope 自身が処理するリクエストを区別できない。
        // そのため、ファーストパーティの非 qwen セッションで sessionId/promptId の突き合わせが
        // まだ必要な運用者は、このフィールドを強制的に有効に戻せる。
        // 【補足】設定 enableRequestMetadata: true で非 qwen モデルにも metadata を送る。
        const result = wire({ enableRequestMetadata: true }, { model });
        expect(result['metadata']).toEqual(META);
      },
    );

    // 【補足】逆に enableRequestMetadata: false なら qwen モデルでも送らない。
    it('omits metadata even for a qwen model when enableRequestMetadata is false', () => {
      const result = wire(
        { enableRequestMetadata: false },
        { model: 'qwen-max' },
      );
      expect(result['metadata']).toBeUndefined();
    });

    // buildRequest has a second, separate return for vision models with its own
    // metadata spread. The gate tests above only exercise the non-vision return, so
    // a regression at the vision call site would ship `metadata` for a non-qwen
    // vision model while every test above stayed green.
    //
    // 日本語
    // buildRequest には、ビジョンモデル用に独自の metadata スプレッドを持つ 2 つ目の別の return がある。
    // 上の判定テストは非ビジョン側の return しか通らないため、ビジョン側の呼び出し箇所で退行が起きると、
    // 上のテストがすべて成功したまま、非 qwen のビジョンモデルに `metadata` を送ってしまう。
    it('ships metadata on the vision path for a qwen-family vision model', () => {
      expectWire(build(provider, { model: 'qwen-vl-max' }), {
        vl_high_resolution_images: true,
        metadata: META,
      });
    });

    it('omits metadata on the vision path when enableRequestMetadata is false', () => {
      // Still the vision branch, so the gate is what changed and not the route.
      // まだビジョン分岐を通っているので、変わったのは判定であって経路ではない。
      // 【補足】vl_high_resolution_images: true があることで、ビジョン分岐を通ったことを確認している。
      expectWire(
        wire({ enableRequestMetadata: false }, { model: 'qwen-vl-max' }),
        { vl_high_resolution_images: true, metadata: undefined },
      );
    });

    it('gates the vision path on the request model, not the configured model', () => {
      // resolveWireModel falls back to the configured model when the request
      // model is missing. A non-qwen configured model with a qwen vision request
      // model is the one input where the two disagree, so it pins which one the
      // vision call site hands the gate.
      //
      // 日本語
      // resolveWireModel は、リクエストのモデルが無い場合に設定上のモデルへフォールバックする。
      // 設定上は非 qwen モデル・リクエストは qwen のビジョンモデル、という組み合わせは両者が食い違う
      // 唯一の入力なので、ビジョン側の呼び出し箇所が判定にどちらを渡すかをこれで固定する。
      expectWire(
        wire({ model: 'ZHIPU/GLM-5.3-Flash' }, { model: 'qwen-vl-max' }),
        { vl_high_resolution_images: true, metadata: META },
      );
    });

    // A side-model generator is built with its own per-model config but shares
    // the session Config, so the gate reads only the provider's own value. The
    // session's value must neither override a per-model opt-out nor fill in a
    // value the cross-provider agent config deliberately cleared.
    //
    // 日本語
    // サイドモデル用のジェネレーターはモデルごとの独自設定で作られるが、セッションの Config は共有する。
    // そのため判定はプロバイダー自身の値だけを読む。セッション側の値は、モデルごとのオプトアウトを
    // 上書きしてはならず、プロバイダー横断のエージェント設定が意図的に消した値を埋めてもならない。
    // 【補足】以下 4 テストで「プロバイダー設定の値だけが効き、セッション値は無視される」ことを両方向から確認する。
    it('prefers the provider config enableRequestMetadata over the session value', () => {
      const result = wire(
        { enableRequestMetadata: false },
        { model: 'ZHIPU/GLM-5.3-Flash' },
        sessionCli({ enableRequestMetadata: true }),
      );
      expect(result['metadata']).toBeUndefined();
    });

    it('honours a provider config enableRequestMetadata when the session sets none', () => {
      const result = wire(
        { enableRequestMetadata: true },
        { model: 'ZHIPU/GLM-5.3-Flash' },
        sessionCli({}),
      );
      expect(result['metadata']).toEqual(META);
    });

    it('ignores the session enableRequestMetadata when the provider config has none', () => {
      // buildAgentContentGeneratorConfig clears every generation field for a
      // cross-provider agent, so undefined here is deliberate and the ambient
      // session value must not fill it in for a vendor-forwarded model.
      // buildAgentContentGeneratorConfig はプロバイダー横断エージェントの生成系フィールドをすべて消すので、
      // ここでの undefined は意図的なもの。ベンダーへ転送されるモデルに対して、
      // 周囲のセッション値でそれを埋めてはならない。
      const result = wire(
        { enableRequestMetadata: undefined },
        { model: 'ZHIPU/GLM-5.3-Flash' },
        sessionCli({ enableRequestMetadata: true }),
      );
      expect(result['metadata']).toBeUndefined();
    });

    it('ignores a session false when the provider config has none', () => {
      // Same isolation in the other direction: a session opt-out must not
      // strip tracing from a cross-provider agent running a first-party model.
      // 逆方向の分離も同様: セッションのオプトアウトが、ファーストパーティモデルを動かす
      // プロバイダー横断エージェントから追跡情報を取り除いてはならない。
      const result = wire(
        { enableRequestMetadata: undefined },
        { model: 'qwen-max' },
        sessionCli({ enableRequestMetadata: false }),
      );
      expect(result['metadata']).toEqual(META);
    });

    // 【補足】社内の IdeaLab ゲートウェイ（alibaba-inc.com 配下なので DashScope 扱い）経由の GPT モデルでも、
    // GPT 用の努力度変換（最上位 reasoning_effort への平坦化、モデルごとの上限への丸め）が働き、
    // samplingParams の max_completion_tokens も保たれることを検証する。
    it.each([
      ['gpt-5.4', 'high', 'high'],
      ['gpt-5.4', 'max', 'xhigh'],
      ['gpt-6-astra', 'max', 'max'],
    ] as const)(
      'maps %s effort %s to flat %s on an IdeaLab gateway',
      (model, effort, expected) => {
        const result = wireM(
          model,
          {
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://idealab.alibaba-inc.com/api/openai/v1',
            ...tier(effort),
            samplingParams: { max_completion_tokens: 1024 },
          },
          { ...tier(effort), max_completion_tokens: 1024 },
        );
        expectWire(result, {
          reasoning_effort: expected,
          reasoning: undefined,
          max_completion_tokens: 1024,
        });
      },
    );

    // 【補足】非ストリーミング時のキャッシュ制御は 'system_only': system だけが cache_control 付きの
    // パート配列に変換され、最後のユーザーメッセージは文字列のまま。
    it('should add cache control to system message only for non-streaming requests', () => {
      const result = provider.buildRequest(
        { ...baseRequest, stream: false },
        'test-prompt-id',
      );
      expect(result.messages).toHaveLength(2);
      const [systemMessage, lastMessage] = result.messages;
      expect(systemMessage.role).toBe('system');
      expect(systemMessage.content).toEqual([
        cachedText('You are a helpful assistant.'),
      ]);
      // Last message should NOT have cache control for non-streaming requests
      // 非ストリーミングのリクエストでは、最後のメッセージにキャッシュ制御を付けてはならない
      expect(lastMessage.role).toBe('user');
      expect(lastMessage.content).toBe('Hello!');
    });

    // 【補足】段階式でない qwen モデル（qwen-max）では、推論努力度が設定されていれば
    // オン/オフスイッチ enable_thinking: true として送る。
    it('sends enable_thinking:true on a qwen model when a reasoning effort is set', () => {
      expect(wire(tier('high'))['enable_thinking']).toBe(true);
    });

    // 【補足】段階式努力度（tiered effort）モデルでは、low〜xhigh を最上位 reasoning_effort として
    // そのまま送り、enable_thinking や入れ子 reasoning は送らない。
    // `describe.each` は describe ブロック自体をパラメータ化する（モデルごとに同じテスト群を実行）。
    describe.each([
      'qwen3.8-max',
      'qwen3.8-max-preview',
      'qwen-latest-series-invite-202610-m6',
      'qwen4-plus',
    ])('%s reasoning effort', (model) => {
      it.each(['low', 'medium', 'high', 'xhigh'] as const)(
        'passes %s through as reasoning_effort',
        (effort) => {
          expectWire(wireM(model, tier(effort), tier(effort)), {
            reasoning_effort: effort,
            enable_thinking: undefined,
            reasoning: undefined,
          });
        },
      );
    });

    describe.each([
      'qwen3.8-max',
      'qwen3.8-max-preview',
      'qwen3.8-max-latest',
      'qwen3.8-max-2026-01-15',
      'qwen-latest-series-invite-202610-m6',
      'qwen4-plus',
    ])('%s reasoning effort ceiling', (model) => {
      // 【補足】'max' を丸めたときの警告は同じプロバイダーで 1 回だけ（スナップショット ID や別名でも同様）。
      it('warns once however many requests the same provider builds', () => {
        const generator = gen({ model, ...tier('max') });
        const request = { model, ...tier('max') };
        build(generator, request, 'first');
        build(generator, request, 'second');

        const clampWarnings = mockDebugLogger.warn.mock.calls.filter(
          (call: unknown[]) =>
            typeof call[0] === 'string' &&
            call[0].includes('tiered-effort family'),
        );
        expect(clampWarnings).toHaveLength(1);
      });

      it('clamps the max tier to xhigh, the strongest tier DashScope accepts', () => {
        const result = wireM(model, tier('max'), tier('max'));
        expect(result['reasoning_effort']).toBe('xhigh');
      });
    });

    // 【補足】DashScope ホスト上の非 qwen モデルは汎用の上限（xhigh）に丸め、入れ子 reasoning のまま送る。
    it('caps a non-qwen model on a DashScope host at the generic ceiling', () => {
      const result = wireM('vendor-compatible-model', tier('max'), tier('max'));
      expect(result['reasoning']).toEqual({ effort: 'xhigh' });
    });

    // 【補足】GLM でも Z.ai のホストではない（DashScope 経由）なので、Z.ai 用の扱いではなく汎用の上限を適用する。
    it('caps a GLM model served over DashScope, which is not a Z.ai host', () => {
      const result = wireM('glm-5.2', tier('max'), tier('max'));
      expect(result['reasoning']).toEqual({ effort: 'xhigh' });
    });

    // 【補足】extra_body で指定した reasoning_effort は設定の段階より優先され、丸めもされない（'max' のまま）。
    it('lets extra_body override qwen3.8-max reasoning_effort', () => {
      const result = wireM(
        'qwen3.8-max',
        { ...tier('low'), extra_body: { reasoning_effort: 'max' } },
        tier('low'),
      );
      expect(result['reasoning_effort']).toBe('max');
    });

    // 【補足】リクエストレベル（samplingParams 相当）の reasoning_effort も設定の段階より優先される。
    it('preserves a request-level qwen3.8-max reasoning_effort override', () => {
      const result = wireM('qwen3.8-max', tier('low'), {
        reasoning_effort: 'max',
        ...tier('low'),
      });
      expectWire(result, { reasoning_effort: 'max', reasoning: undefined });
    });

    // Omitted row keys are undefined/false/{}.
    // 行で省略したキーは undefined / false / {} として扱う。
    // 【補足】思考ノブの優先順位をケース表で検証する。優先度は extra_body > リクエストレベル > 設定（/effort）。
    // 同一層では reasoning_effort が thinking_budget より優先。null の値は「未指定」とみなして下位層に委ねる。
    // テスト名の `$name` はオブジェクト形式の行から name プロパティを埋め込む書式。
    it.each([
      {
        name: 'extra_body thinking_budget over request-level effort',
        extraBody: { enable_thinking: true, thinking_budget: 4096 },
        requestFields: { reasoning_effort: 'max' },
        expectedBudget: 4096,
        expectedThinking: true,
      },
      {
        name: 'request-level thinking_budget over configured effort',
        requestFields: { thinking_budget: 2048 },
        configuredReasoning: true,
        expectedBudget: 2048,
      },
      {
        name: 'extra_body thinking_budget over configured effort',
        extraBody: { thinking_budget: 3072 },
        configuredReasoning: true,
        expectedBudget: 3072,
      },
      {
        name: 'extra_body effort over request-level thinking_budget',
        extraBody: { reasoning_effort: 'max' },
        requestFields: { thinking_budget: 2048 },
        expectedEffort: 'max',
      },
      {
        name: 'request-level effort over a same-layer thinking_budget',
        requestFields: { reasoning_effort: 'high', thinking_budget: 1024 },
        expectedEffort: 'high',
      },
      {
        name: 'null extra_body thinking_budget falls through to configured effort',
        extraBody: { thinking_budget: null },
        configuredReasoning: true,
        expectedEffort: 'low',
      },
      {
        name: 'null extra_body reasoning_effort falls through to configured effort',
        extraBody: { reasoning_effort: null },
        configuredReasoning: true,
        expectedEffort: 'low',
      },
      {
        name: 'null request-level thinking_budget falls through to configured effort',
        requestFields: { thinking_budget: null },
        configuredReasoning: true,
        expectedEffort: 'low',
      },
      {
        name: 'null request-level reasoning_effort falls through to configured effort',
        requestFields: { reasoning_effort: null },
        configuredReasoning: true,
        expectedEffort: 'low',
      },
      {
        name: 'null extra_body enable_thinking is omitted without a configured effort',
        extraBody: { enable_thinking: null },
      },
      {
        name: 'null request-level enable_thinking is omitted without a configured effort',
        requestFields: { enable_thinking: null },
      },
    ])('resolves $name', (testCase) => {
      const result = wireM(
        'qwen3.8-max-preview',
        {
          ...(testCase.configuredReasoning ? tier('low') : {}),
          extra_body: testCase.extraBody,
        },
        testCase.requestFields,
      );
      expectWire(result, {
        reasoning_effort: testCase.expectedEffort,
        thinking_budget: testCase.expectedBudget,
        enable_thinking: testCase.expectedThinking,
        reasoning: undefined,
      });
    });

    // 【補足】同一層（リクエストレベル）で effort と budget が両方あると budget を削除し、その旨を警告する。
    it('warns that the dropped budget came from a request-level same-layer pair', () => {
      wireM(
        'qwen3.8-max-preview',
        {},
        {
          reasoning_effort: 'high',
          thinking_budget: 1024,
        },
      );
      expectDropped('qwen3.8-max-preview', 'high', ['thinking_budget']);
    });

    it('drops the preset enable_thinking when an effort tier ships on qwen3.8-max-preview', () => {
      // The Token Plan preset ships qwen3.8-max-preview with enableThinking,
      // which provider-config.ts turns into extra_body.enable_thinking; the
      // provider merges that extra_body last. With an effort tier selected the
      // wire body must carry reasoning_effort alone, not both competing knobs.
      //
      // 日本語
      // Token Plan のプリセットは qwen3.8-max-preview を enableThinking 付きで提供し、
      // provider-config.ts がそれを extra_body.enable_thinking に変換する。プロバイダーはその extra_body を
      // 最後にマージする。努力度の段階が選ばれている場合、送信ボディには競合する 2 つのノブではなく
      // reasoning_effort だけが載らなければならない。
      const model = 'qwen3.8-max-preview';
      const generator = gen({
        model,
        ...tier('high'),
        extra_body: { enable_thinking: true },
      });
      expectWire(build(generator, { model, ...tier('high') }), {
        reasoning_effort: 'high',
        enable_thinking: undefined,
        reasoning: undefined,
      });
      expectDropped(model, 'high', ['enable_thinking']);

      // The conflict is persistent for this generator; the warn fires once,
      // not on every request.
      // この衝突はこのジェネレーターでは恒常的なので、警告はリクエストごとではなく 1 回だけ出る。
      build(generator, { model, ...tier('high') }, 'test-prompt-id-2');
      expect(mockDebugLogger.warn).toHaveBeenCalledTimes(1);
    });

    it('keeps enable_thinking when a request-level reasoning_effort override ships on a legacy qwen model', () => {
      // Legacy hybrids read enable_thinking, not reasoning_effort; the
      // override passes through as an opaque parameter and must not delete
      // the thinking switch, or the wire would carry no thinking signal.
      // 旧来のハイブリッドモデルは reasoning_effort ではなく enable_thinking を読む。上書き値は不透明な
      // パラメーターとしてそのまま通し、思考スイッチを削除してはならない。そうしないと送信ボディに
      // 思考を有効にする合図が何も無くなってしまう。
      const result = wireM('qwen3.7-max', tier('high'), {
        reasoning_effort: 'max',
        ...tier('high'),
      });
      expectWire(result, { reasoning_effort: 'max', enable_thinking: true });
    });

    it('drops the inert reasoning_effort when it conflicts with thinking_budget on a legacy qwen model', () => {
      // DashScope rejects the reasoning_effort + thinking_budget pair. Legacy
      // hybrids read enable_thinking/thinking_budget, not reasoning_effort, so
      // the inert field goes and the knobs the model reads survive.
      // DashScope は reasoning_effort と thinking_budget の組み合わせを拒否する。旧来のハイブリッドモデルは
      // reasoning_effort ではなく enable_thinking/thinking_budget を読むので、効果の無いフィールドの方を
      // 削除し、モデルが読むノブを残す。
      const result = wireM(
        'qwen3.7-max',
        { ...tier('high'), extra_body: { thinking_budget: 1024 } },
        { reasoning_effort: 'max', ...tier('high') },
      );
      expectWire(result, {
        reasoning_effort: undefined,
        enable_thinking: true,
        thinking_budget: 1024,
      });
    });

    it('drops the inert reasoning_effort for a legacy qwen model with only a user thinking_budget', () => {
      // No config tier: the wire would otherwise carry a single ignored
      // parameter (reasoning_effort) with the meaningful thinking_budget
      // deleted. The user's budget must survive.
      // 設定上の段階が無い場合: そうしないと送信ボディには無視されるパラメーター（reasoning_effort）が
      // 1 つ載るだけで、意味のある thinking_budget が削除されてしまう。ユーザーの予算は残さなければならない。
      const result = wireM('qwen3.7-max', {
        extra_body: { thinking_budget: 4096, reasoning_effort: 'max' },
      });
      expectWire(result, {
        reasoning_effort: undefined,
        thinking_budget: 4096,
        enable_thinking: undefined,
      });
    });

    it('keeps every knob for a non-qwen model with an extra_body enable_thinking and reasoning_effort', () => {
      // glm/kimi presets inject enable_thinking via extra_body; a user
      // reasoning_effort override is an opaque sampling override there, not
      // a thinking switch, and must not delete the preset's switch.
      // glm/kimi のプリセットは extra_body 経由で enable_thinking を注入する。そこでのユーザーの
      // reasoning_effort 上書きは思考スイッチではなく不透明なサンプリング上書きであり、
      // プリセットのスイッチを削除してはならない。
      const result = wireM('glm-5.2', {
        extra_body: { enable_thinking: true, reasoning_effort: 'high' },
      });
      expectWire(result, { enable_thinking: true, reasoning_effort: 'high' });
      expect(mockDebugLogger.warn).not.toHaveBeenCalled();
    });

    it('keeps every knob for a non-qwen model with an extra_body thinking_budget and reasoning_effort', () => {
      // The family gate's observable effect for non-qwen models: a user
      // thinking_budget survives alongside an opaque reasoning_effort
      // override (mutation check: deleting the gate's early return drops
      // the budget here).
      // 非 qwen モデルに対するファミリー判定の観測可能な効果: ユーザーの thinking_budget は
      // 不透明な reasoning_effort 上書きと共存して残る（ミューテーションチェック: 判定の早期 return を
      // 削除すると、ここで budget が消える）。
      const result = wireM('glm-5.2', {
        extra_body: { reasoning_effort: 'high', thinking_budget: 1024 },
      });
      expectWire(result, { reasoning_effort: 'high', thinking_budget: 1024 });
      expect(mockDebugLogger.warn).not.toHaveBeenCalled();
    });

    it('keeps the thinking knobs when reasoning_effort is the none disable value', () => {
      // 'none' is an explicit disable that stays on the wire (pipeline
      // semantics), not a tier that overrides the thinking knobs.
      // 'none' は送信ボディに残る明示的な無効化（パイプラインの意味論）であり、思考ノブを上書きする段階ではない。
      const result = wireM('qwen3.8-max', {
        ...tier('high'),
        extra_body: { enable_thinking: true, reasoning_effort: 'none' },
      });
      expectWire(result, { reasoning_effort: 'none', enable_thinking: true });
    });

    it('honours an explicit extra_body enable_thinking: false over the tier on qwen3.8-max', () => {
      // The off-switch arrives through the documented extra_body escape
      // hatch; deleting it would silently turn thinking back on. Translate
      // it into the family's canonical disable instead.
      // オフのスイッチは文書化された extra_body の抜け道から届く。これを削除すると黙って思考が
      // 再び有効になってしまう。代わりにこのファミリーの正規の無効化（reasoning_effort: 'none'）に変換する。
      const result = wireM('qwen3.8-max', {
        ...tier('high'),
        extra_body: { enable_thinking: false },
      });
      expectWire(result, {
        reasoning_effort: 'none',
        enable_thinking: undefined,
      });
    });

    // 【補足】リクエストレベルの enable_thinking: false も設定の段階より優先され、'none' に変換される。
    it('honours samplingParams enable_thinking: false over the configured tier', () => {
      const result = wireM('qwen3.8-max', tier('high'), {
        enable_thinking: false,
      });
      expectWire(result, {
        reasoning_effort: 'none',
        enable_thinking: undefined,
      });
    });

    // 【補足】上位層（extra_body）の effort は、下位層（リクエストレベル）の無効化より優先される。
    it('keeps extra_body effort over a lower-priority samplingParams disable', () => {
      const result = wireM(
        'qwen3.8-max',
        { ...tier('high'), extra_body: { reasoning_effort: 'max' } },
        { enable_thinking: false },
      );
      expectWire(result, {
        reasoning_effort: 'max',
        enable_thinking: undefined,
      });
    });

    it('keeps the tier over a lower-priority samplingParams disable when extra_body enables thinking', () => {
      // Regression: selection used to register only `enable_thinking ===
      // false`, so the lower-priority disable won cross-layer resolution
      // and rewrote the shipping tier to `none` — inverting the documented
      // extra_body > samplingParams precedence.
      // 退行テスト: 以前の選択処理は `enable_thinking === false` しか登録しなかったため、
      // 優先度の低い無効化が層をまたいだ解決で勝ち、送信する段階を `none` に書き換えていた —
      // 文書化された extra_body > samplingParams の優先順位を逆転させていた。
      const result = wireM(
        'qwen3.8-max',
        { ...tier('high'), extra_body: { enable_thinking: true } },
        { enable_thinking: false },
      );
      expectWire(result, {
        reasoning_effort: 'high',
        enable_thinking: undefined,
      });
      expectDropped('qwen3.8-max', 'high', ['enable_thinking']);
    });

    // 【補足】段階の設定が無ければ、extra_body のオンスイッチ自体がそのまま送られ、警告も出ない。
    it('keeps a higher-priority extra_body enable_thinking over a samplingParams disable without a tier', () => {
      const result = wireM(
        'qwen3.8-max',
        { extra_body: { enable_thinking: true } },
        { enable_thinking: false },
      );
      expectWire(result, {
        enable_thinking: true,
        reasoning_effort: undefined,
      });
      expect(mockDebugLogger.warn).not.toHaveBeenCalled();
    });

    it('keeps a samplingParams budget over the configured tier under an extra_body on-switch', () => {
      // The on-switch blocks lower-priority off-switches but does not choose
      // a value, so the next value-bearing layer still wins over reasoning.
      // オンのスイッチは優先度の低いオフのスイッチを阻止するが値は選ばないので、
      // 値を持つ次の層（ここではリクエストレベルの budget）が引き続き reasoning（設定の段階）に勝つ。
      const result = wireM(
        'qwen3.8-max',
        { ...tier('high'), extra_body: { enable_thinking: true } },
        { thinking_budget: 2048 },
      );
      expectWire(result, {
        reasoning_effort: undefined,
        enable_thinking: true,
        thinking_budget: 2048,
      });
      expectDropped('qwen3.8-max', 'high', ['reasoning_effort']);
    });

    it('keeps higher-priority extra_body thinking knobs over a configured tier', () => {
      // Both extra_body fields outrank the configured reasoning effort, so
      // the lower-priority tier is removed without discarding user knobs.
      // extra_body の両フィールドは設定上の推論努力度より優先度が高いので、
      // ユーザーのノブを捨てずに、優先度の低い段階の方を削除する。
      const result = wireM('qwen3.8-max', {
        ...tier('high'),
        extra_body: { enable_thinking: true, thinking_budget: 1024 },
      });
      expectWire(result, {
        reasoning_effort: undefined,
        enable_thinking: true,
        thinking_budget: 1024,
      });
      expectDropped('qwen3.8-max', 'high', ['reasoning_effort']);
    });

    // 【補足】extra_body の budget は、リクエストレベルの 'none'（無効化の番兵値）より優先される。
    it('keeps a higher-priority budget over a request-level none sentinel', () => {
      const result = wireM(
        'qwen3.8-max',
        { extra_body: { thinking_budget: 4096 } },
        { reasoning_effort: 'none' },
      );
      expectWire(result, {
        reasoning_effort: undefined,
        thinking_budget: 4096,
      });
      expectDropped('qwen3.8-max', 'none', ['reasoning_effort']);
    });

    // 【補足】同様に、リクエストレベルの enable_thinking: false よりも extra_body の budget が優先される。
    it('keeps a higher-priority budget over a request-level disable', () => {
      const result = wireM(
        'qwen3.8-max',
        { extra_body: { thinking_budget: 4096 } },
        { enable_thinking: false },
      );
      expectWire(result, {
        reasoning_effort: undefined,
        enable_thinking: undefined,
        thinking_budget: 4096,
      });
      expectDropped('qwen3.8-max', undefined, ['enable_thinking']);
    });

    // 【補足】無効化（enable_thinking: false）が選ばれた場合は、段階式モデルの正規形
    // reasoning_effort: 'none' に変換し、enable_thinking と thinking_budget はどちらも削除する。
    it.each([
      {
        name: 'extra_body disable over a request-level budget',
        extraBody: { enable_thinking: false },
        requestFields: { thinking_budget: 4096 },
      },
      {
        name: 'same-layer extra_body disable and budget',
        extraBody: { enable_thinking: false, thinking_budget: 1024 },
      },
      {
        name: 'same-layer request-level disable and budget',
        requestFields: { enable_thinking: false, thinking_budget: 2048 },
      },
    ])('canonicalizes $name without a configured tier', (testCase) => {
      const result = wireM(
        'qwen3.8-max',
        { extra_body: testCase.extraBody },
        testCase.requestFields,
      );
      expectWire(result, {
        reasoning_effort: 'none',
        enable_thinking: undefined,
        thinking_budget: undefined,
      });
      expectDropped('qwen3.8-max', undefined, [
        'enable_thinking',
        'thinking_budget',
      ]);
    });

    // 【補足】旧来 Qwen（qwen3.7-max）では 'none' は意味を持たない不透明な値なので、budget の方を残す。
    it('keeps a legacy Qwen budget over an opaque none effort', () => {
      const result = wireM('qwen3.7-max', {
        extra_body: { thinking_budget: 4096, reasoning_effort: 'none' },
      });
      expectWire(result, {
        reasoning_effort: undefined,
        thinking_budget: 4096,
      });
    });

    // 【補足】extra_body で明示的に無効化した場合、設定の段階と同層の budget を含め衝突ノブをすべて削除する。
    it('drops every conflicting knob when extra_body explicitly disables thinking', () => {
      const result = wireM('qwen3.8-max', {
        ...tier('high'),
        extra_body: { enable_thinking: false, thinking_budget: 1024 },
      });
      expectWire(result, {
        reasoning_effort: 'none',
        enable_thinking: undefined,
        thinking_budget: undefined,
      });
      expectDropped('qwen3.8-max', 'high', [
        'enable_thinking',
        'thinking_budget',
      ]);
    });

    // 【補足】'none' で無効化される場合、明示した budget も削除される。
    it('drops an explicit budget when none disables thinking', () => {
      const result = wireM(
        'qwen3.8-max',
        { extra_body: { enable_thinking: false, thinking_budget: 1024 } },
        { reasoning_effort: 'none' },
      );
      expectWire(result, {
        reasoning_effort: 'none',
        enable_thinking: undefined,
        thinking_budget: undefined,
      });
      expectDropped('qwen3.8-max', 'none', [
        'enable_thinking',
        'thinking_budget',
      ]);
    });

    // 【補足】日付付きスナップショット ID や -latest 別名でも段階式モデルとして認識されること。
    it.each(['qwen3.8-max-2026-01-15', 'qwen3.8-max-latest'])(
      'passes effort through and drops the preset enable_thinking for the %s snapshot/alias id',
      (model) => {
        const result = wireM(model, {
          ...tier('xhigh'),
          extra_body: { enable_thinking: true },
        });
        expectWire(result, {
          reasoning_effort: 'xhigh',
          enable_thinking: undefined,
        });
      },
    );

    // 【補足】同一層内の削除（budget）と層をまたぐ削除（enable_thinking）を 1 回の警告にまとめて報告する。
    it('reports cross-layer and same-layer drops together', () => {
      const result = wireM('qwen3.8-max', {
        extra_body: {
          enable_thinking: true,
          reasoning_effort: 'high',
          thinking_budget: 1024,
        },
      });
      expectWire(result, {
        reasoning_effort: 'high',
        enable_thinking: undefined,
        thinking_budget: undefined,
      });
      expectDropped('qwen3.8-max', 'high', [
        'thinking_budget',
        'enable_thinking',
      ]);
    });

    // 【補足】値が undefined のキーは「無いもの」として扱い、削除の警告を出さない。
    it('does not warn about an undefined thinking_budget key', () => {
      const result = wireM('qwen3.8-max', {
        extra_body: { reasoning_effort: 'high', thinking_budget: undefined },
      });
      expectWire(result, {
        reasoning_effort: 'high',
        thinking_budget: undefined,
      });
      expect(mockDebugLogger.warn).not.toHaveBeenCalled();
    });

    it('keeps thinking_budget alongside enable_thinking on legacy qwen models', () => {
      // thinking_budget + enable_thinking is a valid pair on hybrid models;
      // only the reasoning_effort combination is rejected.
      // ハイブリッドモデルでは thinking_budget + enable_thinking は正しい組み合わせで、
      // 拒否されるのは reasoning_effort との組み合わせだけである。
      const result = wireM('qwen3.7-max', {
        ...tier('high'),
        extra_body: { thinking_budget: 1024 },
      });
      expectWire(result, { enable_thinking: true, thinking_budget: 1024 });
    });

    it('vision model: keeps enable_thinking when extra_body ships a reasoning_effort override', () => {
      // qwen-vl-max is a legacy hybrid that reads enable_thinking; the
      // vision branch merges extra_body last like the text path, and the
      // override must not delete the thinking switch there either.
      // qwen-vl-max は enable_thinking を読む旧来のハイブリッドモデル。ビジョン分岐もテキスト経路と同様に
      // extra_body を最後にマージするので、そこでも上書き値が思考スイッチを削除してはならない。
      const result = wireM('qwen-vl-max', {
        ...tier('high'),
        extra_body: { reasoning_effort: 'max' },
      });
      expectWire(result, {
        reasoning_effort: 'max',
        enable_thinking: true,
        vl_high_resolution_images: true,
      });
    });

    it('vision model: drops the inert reasoning_effort against a thinking_budget on the vision branch too', () => {
      // qwen-vl-max is a legacy hybrid; the vision branch resolves the budget
      // conflict the same way as the text path: the inert reasoning_effort
      // goes, the knobs the model reads survive.
      // qwen-vl-max は旧来のハイブリッドモデル。ビジョン分岐でも予算の衝突をテキスト経路と同じ方法で
      // 解決する: 効果の無い reasoning_effort を削除し、モデルが読むノブを残す。
      const result = wireM(
        'qwen-vl-max',
        { ...tier('high'), extra_body: { thinking_budget: 2048 } },
        { reasoning_effort: 'max' },
      );
      expectWire(result, {
        reasoning_effort: undefined,
        enable_thinking: true,
        thinking_budget: 2048,
        vl_high_resolution_images: true,
      });
    });

    it('strips the pipeline-injected nested reasoning when enable_thinking is added on a qwen model', () => {
      // The pipeline injects a nested `reasoning: { effort }` object for
      // OpenAI-compatible endpoints. qwen drives thinking via `enable_thinking`,
      // so shipping both would send two competing knobs — the nested form must
      // be dropped (mirrors deepseek.ts / zai.ts).
      // パイプラインは OpenAI 互換エンドポイント向けに入れ子の `reasoning: { effort }` オブジェクトを注入する。
      // qwen は `enable_thinking` で思考を制御するため、両方を送ると競合する 2 つのノブを送ることになる —
      // 入れ子の形式は削除しなければならない（deepseek.ts / zai.ts と同じ扱い）。
      expectWire(wire(tier('high'), tier('high')), {
        enable_thinking: true,
        reasoning: undefined,
      });
    });

    it('vision model: injects enable_thinking and strips nested reasoning on a qwen-vl model', () => {
      // The vision branch of buildRequest duplicates the enable_thinking / strip
      // logic; exercise it directly so a divergence from the text path is caught.
      // buildRequest のビジョン分岐は enable_thinking の付与と入れ子 reasoning の削除のロジックを複製している。
      // テキスト経路との食い違いを検出できるよう、直接この分岐を実行する。
      expectWire(wireM('qwen-vl-max', tier('high'), tier('high')), {
        enable_thinking: true,
        reasoning: undefined,
        vl_high_resolution_images: true,
      });
    });

    // 【補足】非 qwen モデル（glm-4.6）では enable_thinking を付けず、入れ子 reasoning もそのまま残す。
    // 以下 2 テストも含め、qwen 固有の思考制御を他社モデルに適用しないことの確認。
    it('keeps the nested reasoning for a non-qwen wire model (no enable_thinking, no strip)', () => {
      expectWire(wireM('glm-4.6', tier('high'), tier('high')), {
        enable_thinking: undefined,
        reasoning: { effort: 'high' },
      });
    });

    it('omits enable_thinking when no reasoning effort is set', () => {
      expect(build(provider)['enable_thinking']).toBeUndefined();
    });

    it('does not send enable_thinking for a non-qwen wire model even with effort set', () => {
      expect(wireM('glm-4.6', tier('high'))['enable_thinking']).toBeUndefined();
    });

    // 【補足】キャッシュ制御テスト用のフィクスチャ: system + ツール結果 2 件 + user の履歴と、ダミーのツール定義。
    const toolHistory = (): OpenAI.Chat.ChatCompletionMessageParam[] => [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'tool', content: 'First tool output', tool_call_id: 'call_1' },
      { role: 'tool', content: 'Second tool output', tool_call_id: 'call_2' },
      { role: 'user', content: 'Hello!' },
    ];
    const mockTools = (): OpenAI.Chat.ChatCompletionTool[] => [
      {
        type: 'function',
        function: {
          name: 'mockTool',
          parameters: { type: 'object', properties: {} },
        },
      },
    ];
    // System message cached; tool messages left unchanged.
    // system メッセージはキャッシュ対象になり、ツールメッセージは変更されないことを確認する。
    const expectCachedSystemAndTools = (
      result: OpenAI.Chat.ChatCompletionCreateParams,
    ) => {
      expect(result.messages).toHaveLength(4);
      expect(result.messages[0].content).toEqual([
        cachedText('You are a helpful assistant.'),
      ]);
      expect(result.messages[1].role).toBe('tool');
      expect(result.messages[1].content).toBe('First tool output');
      expect(result.messages[2].role).toBe('tool');
      expect(result.messages[2].content).toBe('Second tool output');
    };

    // 【補足】ツール付きの非ストリーミングでも system のみキャッシュ対象。最後のメッセージにも
    // ツール定義にも cache_control は付かない。
    it('should add cache control to system message only for non-streaming requests with tools', () => {
      const result = provider.buildRequest(
        {
          ...baseRequest,
          messages: toolHistory(),
          tools: mockTools(),
          stream: false,
        },
        'test-prompt-id',
      );
      expectCachedSystemAndTools(result);
      // Neither the last message nor the tools get cache control when not streaming.
      // ストリーミングでない場合、最後のメッセージにもツールにもキャッシュ制御は付かない。
      expect(result.messages[3].role).toBe('user');
      expect(result.messages[3].content).toBe('Hello!');
      const tools = result.tools as Array<{ cache_control?: unknown }>;
      expect(tools).toBeDefined();
      expect(tools).toHaveLength(1);
      expect(tools[0].cache_control).toBeUndefined();
    });

    // 【補足】ストリーミング時は 'all': system に加えて最新の履歴メッセージ（最後の user）にも付ける。
    it('should add cache control to system and last history message but not tool definitions for streaming requests', () => {
      const result = provider.buildRequest(
        {
          ...baseRequest,
          stream: true,
          messages: toolHistory(),
          tools: mockTools(),
        },
        'test-prompt-id',
      );
      expectCachedSystemAndTools(result);
      expect(result.messages[3].content).toEqual([cachedText('Hello!')]);
      // DashScope ignores cache_control on tool definitions; the system
      // marker already covers them because they render before the system.
      // DashScope はツール定義上の cache_control を無視する。ツール定義は system より前に展開されるので、
      // system のマーカーが既にそれらをカバーしている。
      const tools = result.tools as Array<{ cache_control?: unknown }>;
      expect(tools).toBeDefined();
      expect(tools).toHaveLength(1);
      expect(tools[0].cache_control).toBeUndefined();
    });

    // 【補足】tools 未定義のリクエストでは、ツールメッセージにキャッシュ制御を付けず、tools も追加しない。
    it('should not add cache control to tool messages when request.tools is undefined', () => {
      const result = provider.buildRequest(
        {
          ...baseRequest,
          messages: [
            { role: 'system', content: 'You are a helpful assistant.' },
            { role: 'tool', content: 'Tool output', tool_call_id: 'call_1' },
            { role: 'user', content: 'Hello!' },
          ],
        },
        'test-prompt-id',
      );

      expect(result.messages).toHaveLength(3);
      expect(result.messages[1].role).toBe('tool');
      expect(result.messages[1].content).toBe('Tool output');
      expect(result.tools).toBeUndefined();
    });

    it('should include metadata in the request', () => {
      expect(
        provider.buildRequest(baseRequest, 'test-prompt-id').metadata,
      ).toEqual(META);
    });

    // 【補足】max_tokens やサンプリング系パラメータなど、元のリクエストの値を保持すること。
    it('should preserve all original request parameters', () => {
      const result = build(provider, { max_tokens: 1000, ...sampling() });
      expect(result['model']).toBe('qwen-max');
      expect(result['max_tokens']).toBe(1000);
      expectWire(result, sampling());
    });

    it('should skip cache control when disabled', () => {
      vi.mocked(mockCliConfig.getContentGeneratorConfig).mockReturnValue({
        model: 'qwen-max',
        enableCacheControl: false,
      });
      const result = provider.buildRequest(baseRequest, 'test-prompt-id');
      // Messages should remain as strings (not converted to array format)
      // メッセージは文字列のまま（配列形式に変換されない）であるべき
      // 【補足】セッション設定 enableCacheControl: false ならキャッシュ制御を一切行わない。
      expect(result.messages[0].content).toBe('You are a helpful assistant.');
      expect(result.messages[1].content).toBe('Hello!');
    });

    // 【補足】isolatedRoute（独立ルート）では、セッション設定ではなくプロバイダー自身の
    // enableCacheControl を使う。セッション側にはわざと逆の値を入れて、どちらが効いたかを判別している。
    it.each([true, false])(
      'uses the isolated route cache control setting (%s)',
      (enableCacheControl) => {
        vi.mocked(mockCliConfig.getContentGeneratorConfig).mockReturnValue({
          model: 'qwen-max',
          enableCacheControl: !enableCacheControl,
        });
        const isolated = gen({ isolatedRoute: true, enableCacheControl });
        const system = 'You are a helpful assistant.';
        const result = isolated.buildRequest(baseRequest, 'test-prompt-id');
        expect(result.messages[0].content).toEqual(
          enableCacheControl ? [cachedText(system)] : system,
        );
      },
    );

    it('should handle messages with array content for streaming requests', () => {
      // stream: true triggers cache control on the last message.
      // stream: true により、最後のメッセージにキャッシュ制御が付く。
      // 【補足】配列 content では最後のパートにだけマーカーが付く。
      const result = send(
        [{ role: 'user', content: [txt('Hello'), txt('World')] }],
        { stream: true },
      );
      const message = result.messages[0];
      expect(Array.isArray(message.content)).toBe(true);
      const content = message.content as Part[];
      expect(content).toHaveLength(2);
      expect(content[1]).toEqual(cachedText('World'));
    });

    // glm-* on DashScope drop array-form content on tool-less ("plain") chat
    // requests. For glm models with no function-calling context the provider
    // skips cache control and collapses text content to plain strings, so
    // side-queries like web_fetch aren't silently emptied. Other models and
    // tool-bearing requests keep the existing cache-control path untouched.
    //
    // 日本語
    // DashScope 上の glm-* は、ツールの無い（"プレーンな"）チャットリクエストで配列形式の content を
    // 捨ててしまう。関数呼び出しの文脈が無い glm モデルでは、プロバイダーはキャッシュ制御を省略し、
    // テキスト content を単純な文字列に畳み込む。これにより web_fetch のような副問い合わせが
    // 黙って空にされることを防ぐ。他のモデルやツール付きリクエストは従来のキャッシュ制御経路のまま。
    // 【補足】glm(): glm-5.2・非ストリーミングでリクエストを組み立てるヘルパー。
    describe('glm array-drop fix (plain-text flatten)', () => {
      const glm = (
        messages: OpenAI.Chat.ChatCompletionMessageParam[],
        extra: Wire = {},
      ) => send(messages, { model: 'glm-5.2', stream: false, ...extra });

      it('should flatten system and user text content to strings for a glm tool-less request', () => {
        const result = glm([
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: [txt('Summarize this page.')] },
        ]);
        // No cache_control is applied; both messages become plain strings.
        // cache_control は付かず、両方のメッセージが単純な文字列になる。
        expect(result.messages[0].content).toBe('You are a helpful assistant.');
        expect(result.messages[1].content).toBe('Summarize this page.');
      });

      // 【補足】複数のテキストパートは空行（"\n\n"）区切りで連結する。
      it('should join multi-part text-only array content with blank lines', () => {
        const result = glm([
          { role: 'user', content: [txt('First block'), txt('Second block')] },
        ]);
        expect(result.messages[0].content).toBe('First block\n\nSecond block');
      });

      // 【補足】ストリーミング時（通常なら最後のメッセージにキャッシュマーカーを付ける）でも平坦化を優先する。
      it('should flatten the streamed last message too for a glm tool-less request', () => {
        const result = glm([{ role: 'user', content: [txt('Hello')] }], {
          stream: true,
        });
        expect(result.messages[0].content).toBe('Hello');
      });

      it('should NOT flatten array content that contains a non-text (media) part', () => {
        const result = glm([
          {
            role: 'user',
            content: [txt('What is this?'), img('https://example.com/x.jpg')],
          },
        ]);
        // The whole message is left untouched (cannot be a plain string).
        // メッセージ全体をそのまま残す（単純な文字列にはできないため）。
        expect(result.messages[0].content).toEqual([
          txt('What is this?'),
          img('https://example.com/x.jpg'),
        ]);
      });

      // 【補足】空配列は空文字に変えず、そのまま残す。
      it('should leave an empty content array unchanged for a glm tool-less request', () => {
        const result = glm([{ role: 'user', content: [] }]);
        expect(result.messages[0].content).toEqual([]);
      });

      // 【補足】平坦化はキャッシュ制御の有無とは独立に行われる（キャッシュ無効でも平坦化する）。
      it('should flatten glm content even when cache control is disabled', () => {
        vi.mocked(mockCliConfig.getContentGeneratorConfig).mockReturnValue({
          model: 'glm-5.2',
          enableCacheControl: false,
        });
        const result = glm([
          { role: 'system', content: [txt('Sys')] },
          { role: 'user', content: [txt('Hi')] },
        ]);
        expect(result.messages[0].content).toBe('Sys');
        expect(result.messages[1].content).toBe('Hi');
      });

      // Any function-calling signal (a tools field, an assistant tool_call, or a
      // tool result in history) keeps glm out of the flatten path: cache control
      // is applied and array content is preserved.
      // 関数呼び出しの兆候（tools フィールド、アシスタントの tool_call、履歴中のツール結果）が
      // 1 つでもあれば glm は平坦化経路から外れる: キャッシュ制御が適用され、配列 content は保持される。
      // 【補足】userIndex は各ケースでユーザーメッセージが入る位置（追加メッセージの数で変わる）。
      const functionCallingCases: Array<{
        name: string;
        extraMessages: OpenAI.Chat.ChatCompletionMessageParam[];
        tools?: OpenAI.Chat.ChatCompletionTool[];
        userIndex: number;
      }> = [
        {
          name: 'declares tools',
          extraMessages: [],
          tools: [
            {
              type: 'function',
              function: {
                name: 'noop',
                parameters: { type: 'object', properties: {} },
              },
            },
          ],
          userIndex: 1,
        },
        {
          name: 'has an assistant turn with tool_calls',
          extraMessages: [
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'noop', arguments: '{}' },
                },
              ],
            },
          ],
          userIndex: 2,
        },
        {
          name: 'has tool-result history',
          extraMessages: [
            { role: 'tool', content: 'tool result', tool_call_id: 'call_1' },
          ],
          userIndex: 2,
        },
      ];

      it.each(functionCallingCases)(
        'should keep cache control and array content for a glm request that $name',
        ({ extraMessages, tools, userIndex }) => {
          const result = glm(
            [
              { role: 'system', content: 'Sys' },
              ...extraMessages,
              { role: 'user', content: [txt('Hi')] },
            ],
            tools ? { tools } : {},
          );
          expect(result.messages[0].content).toEqual([cachedText('Sys')]);
          expect(Array.isArray(result.messages[userIndex].content)).toBe(true);
        },
      );

      it('should NOT flatten content for a non-glm tool-less request', () => {
        const result = send(
          [
            { role: 'system', content: 'Sys' },
            { role: 'user', content: [txt('Hi')] },
          ],
          { stream: false },
        );
        // Non-glm: existing behavior — system cached as array, user untouched.
        // glm 以外: 従来の挙動 — system は配列としてキャッシュ対象になり、user は変更されない。
        expect(result.messages[0].content).toEqual([cachedText('Sys')]);
        expect(result.messages[1].content).toEqual([txt('Hi')]);
      });
    });

    // 【補足】メッセージが空でも例外にならず、metadata は付く。
    it('should handle empty messages array', () => {
      const result = send([]);
      expect(result.messages).toEqual([]);
      expect(result.metadata).toBeDefined();
    });

    it('should handle messages without content for streaming requests', () => {
      const result = send(
        [
          { role: 'assistant', content: null },
          { role: 'user', content: 'Hello' },
        ],
        { stream: true },
      );
      expect(result.messages[0].content).toBeNull();
      // The last message gets cache control when streaming.
      // ストリーミング時は最後のメッセージにキャッシュ制御が付く。
      // 【補足】content: null のアシスタントメッセージは null のまま変更しない。
      expect(result.messages[1].content).toEqual([cachedText('Hello')]);
    });

    it('should add cache control to last text item in mixed content for streaming requests', () => {
      const result = send(
        [
          {
            role: 'user',
            content: [
              txt('Look at this image:'),
              img('https://example.com/image.jpg'),
              txt('What do you see?'),
            ],
          },
        ],
        { stream: true },
      );
      const content = result.messages[0].content as Part[];
      expect(content).toHaveLength(3);
      expect(content[2]).toEqual(cachedText('What do you see?'));
      // Image item should remain unchanged
      // 画像の要素は変更されないままであるべき
      // 【補足】テキスト・画像・テキストの混在では、最後のテキストにマーカーが付く。
      expect(content[1]).toEqual(img('https://example.com/image.jpg'));
    });

    // 【補足】最後のパートが画像でも、その画像パートにマーカーを付ける（テキストを探して遡らない）。
    it('should add cache control to last item even if not text for streaming requests', () => {
      const result = send(
        [
          {
            role: 'user',
            content: [
              txt('Look at this:'),
              img('https://example.com/image.jpg'),
            ],
          },
        ],
        { stream: true },
      );
      const content = result.messages[0].content as Part[];
      expect(content).toHaveLength(2);
      expect(content[1]).toEqual({
        ...img('https://example.com/image.jpg'),
        cache_control: EPHEMERAL,
      });
    });
  });

  // 【補足】キャッシュ制御の境界ケース: system のみ、system 無し、空の content 配列。
  describe('cache control edge cases', () => {
    it('should handle request with only system message', () => {
      const result = send([{ role: 'system', content: 'System prompt' }]);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].content).toEqual([cachedText('System prompt')]);
    });

    it('should handle request without system message for streaming requests', () => {
      const result = send(
        [
          { role: 'user', content: 'First message' },
          { role: 'assistant', content: 'Response' },
          { role: 'user', content: 'Second message' },
        ],
        { stream: true },
      );
      expect(result.messages).toHaveLength(3);
      // Only the last message gets cache control (no system message).
      // 最後のメッセージだけにキャッシュ制御が付く（system メッセージが無いため）。
      expect(result.messages[0].content).toBe('First message');
      expect(result.messages[1].content).toBe('Response');
      expect(result.messages[2].content).toEqual([
        cachedText('Second message'),
      ]);
    });

    it('should handle empty content array for streaming requests', () => {
      const result = send([{ role: 'user', content: [] }], { stream: true });
      expect(result.messages[0].content).toEqual([]);
    });
  });

  // 【補足】再添付（reattach）境界とキャッシュブレークポイントの関係（issue #11627）。
  // 背景: 最近の画像やメモリカタログなど、リクエストごとに作り直されて履歴に保存されない
  // 「再添付」パートが最後のユーザーメッセージ末尾に付くことがある。そこにブレークポイントを置くと、
  // 次のターンでは同じ内容が存在しないためキャッシュを読み戻せない。また DashScope のゲートウェイは
  // メッセージ単位でキャッシュ境界を扱うため、再添付を含むメッセージ内のブロックに印を付けても効果が無い。
  // そこで、そのメッセージより前の安定したメッセージ（無ければ system）へブレークポイントを移す。
  // streamed(): ストリーミング（キャッシュ制御 'all'）で reattachBlockCount を指定して組み立てる。
  // contentAt(): 指定位置のメッセージの content をパート配列として取り出す。
  describe('reattach boundary cache control (issue #11627)', () => {
    const reattachImageBlock = {
      type: 'image_url' as const,
      image_url: { url: 'data:image/png;base64,AAAA' },
    };
    const streamed = (
      messages: OpenAI.Chat.ChatCompletionMessageParam[],
      reattachBlockCount?: number,
    ) => send(messages, { stream: true }, reattachBlockCount);
    const contentAt = (
      result: OpenAI.Chat.ChatCompletionCreateParams,
      index: number,
    ) => result.messages[index]?.content as Part[] | undefined;

    it('places the conversation breakpoint before reattached parts appended to the last user message', () => {
      const result = streamed(
        [
          { role: 'system', content: 'System prompt' },
          {
            role: 'user',
            content: [
              txt('Stable user text'),
              txt('Recent images reattached'),
              reattachImageBlock,
            ],
          },
        ],
        2,
      );
      const content = contentAt(result, 1);
      expect(content).toHaveLength(3);
      // The gateway's cache boundary is message-level, so no block inside the
      // attachment-bearing message is marked; with no earlier conversational
      // message, the conversation anchor degrades onto the system message.
      // ゲートウェイのキャッシュ境界はメッセージ単位なので、添付を含むメッセージ内のブロックには印を付けない。
      // それより前に会話のメッセージが無いため、会話側のアンカーは system メッセージに格下げされる。
      expect(content?.[0]).not.toHaveProperty('cache_control');
      expect(content?.[1]).not.toHaveProperty('cache_control');
      expect(content?.[2]).not.toHaveProperty('cache_control');
      expect(result.messages[0]?.content).toEqual([
        cachedText('System prompt'),
      ]);
    });

    it('places the conversation breakpoint before the request-only memory catalog', () => {
      // Driven end to end through the real append + counter: the catalog part
      // is regenerated per request and never stored, so anchoring on it writes
      // an entry the next turn cannot read back (issue #11627's invariant).
      // 実際の追記処理とカウンターを通してエンドツーエンドで動かす: カタログのパートはリクエストごとに
      // 再生成され保存されないため、そこをアンカーにすると次のターンで読み戻せないエントリーを書き込んでしまう
      // （issue #11627 の不変条件）。
      // 【補足】appendAutoMemoryContext（../../../memory/request-context.ts）が付けたメモリカタログのパート数を
      // trailingReattachPartCount（../../../services/image-payload-references.ts）が数え、それを渡している。
      const contents = appendAutoMemoryContext(
        [{ role: 'user', parts: [{ text: 'what changed?' }] }],
        'current memory catalog',
      );
      const result = streamed(
        [
          { role: 'system', content: 'System prompt' },
          {
            role: 'user',
            content: [txt('what changed?'), txt('current memory catalog')],
          },
        ],
        trailingReattachPartCount(contents),
      );
      const content = contentAt(result, 1);
      expect(trailingReattachPartCount(contents)).toBe(1);
      // Same message-level rule: the part carrying the regenerated catalog
      // shares its message with the stable question, so nothing in this
      // message is marked; the anchor degrades onto the system message.
      // 同じメッセージ単位のルール: 再生成されるカタログを運ぶパートは安定した質問と同じメッセージにあるので、
      // このメッセージ内では何にも印を付けない。アンカーは system メッセージに格下げされる。
      expect(content?.[0]).not.toHaveProperty('cache_control');
      expect(content?.[1]).not.toHaveProperty('cache_control');
      expect(result.messages[0]?.content).toEqual([
        cachedText('System prompt'),
      ]);
    });

    it('walks back to the previous message when the whole last message is reattach', () => {
      const result = streamed(
        [
          { role: 'system', content: 'System prompt' },
          { role: 'user', content: 'Stable user text' },
          {
            role: 'user',
            content: [txt('Recent images reattached'), reattachImageBlock],
          },
        ],
        2,
      );
      // The last message is entirely reattach content: it must not be marked.
      // 最後のメッセージは丸ごと再添付の内容なので、印を付けてはならない。
      const lastContent = contentAt(result, 2);
      expect(lastContent?.[0]).not.toHaveProperty('cache_control');
      expect(lastContent?.[1]).not.toHaveProperty('cache_control');
      // The breakpoint moves onto the previous stable message instead.
      // 代わりにブレークポイントは 1 つ前の安定したメッセージへ移る。
      expect(result.messages[1]?.content).toEqual([
        cachedText('Stable user text'),
      ]);
    });

    it('keeps the last-block anchor when no reattach boundary is supplied', () => {
      const result = streamed([
        { role: 'system', content: 'System prompt' },
        {
          role: 'user',
          content: [txt('Stable user text'), reattachImageBlock],
        },
      ]);
      const content = contentAt(result, 1);
      // Unchanged behavior: last block keeps the breakpoint.
      // 従来どおりの挙動: 最後のブロックがブレークポイントを持つ。
      // 【補足】reattachBlockCount を渡さなければ（既定 0）再添付境界の処理は行われない。
      expect(content?.[1]).toMatchObject({
        type: 'image_url',
        cache_control: EPHEMERAL,
      });
      expect(content?.[0]).not.toHaveProperty('cache_control');
    });

    it('skips an empty-string tool result when walking back to a stable block', () => {
      const result = streamed(
        [
          { role: 'system', content: 'System prompt' },
          { role: 'tool', tool_call_id: 'call_1', content: '' },
          {
            role: 'user',
            content: [txt('Recent images reattached'), reattachImageBlock],
          },
        ],
        2,
      );
      // The empty tool result stays a bare string — not rewritten into a
      // fabricated zero-length text part carrying cache_control.
      // 空のツール結果は素の文字列のまま残る — cache_control を持つ長さ 0 のテキストパートを
      // でっち上げて書き換えたりはしない。
      expect(result.messages[1]?.content).toBe('');
      // The breakpoint degrades to the system message (system-only caching).
      // ブレークポイントは system メッセージに格下げされる（system のみのキャッシュ）。
      expect(result.messages[0]?.content).toEqual([
        cachedText('System prompt'),
      ]);
    });

    it('lifts the conversation breakpoint off the attachment-bearing message instead of anchoring within it', () => {
      const result = streamed(
        [
          { role: 'system', content: 'System prompt' },
          {
            role: 'user',
            content: [
              txt('look at this screenshot'),
              reattachImageBlock,
              txt('Recent images reattached'),
              reattachImageBlock,
            ],
          },
        ],
        2,
      );
      const content = contentAt(result, 1);
      // A block-level anchor inside this message measures the same as no
      // conversation breakpoint at all on the message-level gateway, so no
      // block here is marked — the anchor moves before the whole message.
      // メッセージ単位のゲートウェイでは、このメッセージ内のブロック単位のアンカーは、会話のブレークポイントが
      // まったく無いのと同じ結果になる。そのためここではどのブロックにも印を付けず、
      // アンカーはメッセージ全体の手前に移る。
      expect(content?.[0]).not.toHaveProperty('cache_control');
      expect(content?.[1]).not.toHaveProperty('cache_control');
      expect(content?.[2]).not.toHaveProperty('cache_control');
      expect(content?.[3]).not.toHaveProperty('cache_control');
      expect(result.messages[0]?.content).toEqual([
        cachedText('System prompt'),
      ]);
    });

    it('anchors on the assistant message preceding the attachment-bearing user message', () => {
      const result = streamed(
        [
          { role: 'system', content: 'System prompt' },
          { role: 'assistant', content: 'Earlier answer' },
          {
            role: 'user',
            content: [
              txt('Follow-up question'),
              txt('Recent images reattached'),
              reattachImageBlock,
            ],
          },
        ],
        2,
      );
      // The dominant interactive layout: the conversation breakpoint moves
      // entirely before the attachment-bearing message, so the cached prefix
      // covers the whole prior conversation.
      // 対話利用で最も一般的な構成: 会話のブレークポイントは添付を含むメッセージより完全に前へ移るので、
      // キャッシュされる先頭部分（prefix）がそれまでの会話全体をカバーする。
      expect(result.messages[1]?.content).toEqual([
        cachedText('Earlier answer'),
      ]);
      const content = contentAt(result, 2);
      expect(content?.[0]).not.toHaveProperty('cache_control');
      expect(content?.[1]).not.toHaveProperty('cache_control');
      expect(content?.[2]).not.toHaveProperty('cache_control');
    });

    it('skips an empty-string tool result when stepping back off the attachment-bearing message', () => {
      const result = streamed(
        [
          { role: 'system', content: 'System prompt' },
          { role: 'tool', tool_call_id: 'call_1', content: '' },
          {
            role: 'user',
            content: [
              txt('Stable user text'),
              txt('Recent images reattached'),
              reattachImageBlock,
            ],
          },
        ],
        2,
      );
      // The empty tool result stays a bare string and carries no anchor.
      // 空のツール結果は素の文字列のままで、アンカーを持たない。
      expect(result.messages[1]?.content).toBe('');
      const content = contentAt(result, 2);
      expect(content?.[0]).not.toHaveProperty('cache_control');
      // With no earlier conversational content, the conversation anchor
      // degrades to the system message.
      // それより前に会話の内容が無いので、会話のアンカーは system メッセージに格下げされる。
      expect(result.messages[0]?.content).toEqual([
        cachedText('System prompt'),
      ]);
    });
  });

  // 【補足】出力トークン上限・extra_body のマージ・preserve_thinking・tool_stream の検証。
  // hello(): 'Hello' だけのリクエストを指定モデル・追加フィールド・プロバイダーで組み立てる。
  describe('output token limits', () => {
    const hello = (
      model: string,
      extra: Wire = {},
      p: DashScopeOpenAICompatibleProvider = provider,
    ) =>
      p.buildRequest(
        {
          model,
          messages: [{ role: 'user', content: 'Hello' }],
          ...extra,
        } as OpenAI.Chat.ChatCompletionCreateParams,
        'test-prompt-id',
      ) as unknown as Wire;

    it.each([
      // qwen3-max caps output at 32K.
      // qwen3-max の出力上限は 32K。
      [
        'should limit max_tokens when it exceeds model limit',
        'qwen3-max',
        { max_tokens: 100000 },
        32768,
      ],
      [
        'should not modify max_tokens when it is within model limit',
        'qwen3-max',
        { max_tokens: 1000 },
        1000,
      ],
      [
        'should set model max_tokens default when not present in request',
        'qwen3-max',
        {},
        32768,
      ],
      [
        'should set model max_tokens when null is provided',
        'qwen3-max',
        { max_tokens: null },
        32768,
      ],
      // Unknown models: respect the user's value (the backend may support it).
      // 未知のモデル: ユーザーの値を尊重する（バックエンドが対応している可能性がある）。
      [
        'should respect user max_tokens for unknown models',
        'unknown-model',
        { max_tokens: 40000 },
        40000,
      ],
    ])('%s', (_title, model, extra, expected) => {
      expect(hello(model, extra)['max_tokens']).toBe(expected);
    });

    // DashScope serves MiniMax-M2.5 with a 32K cap, below the 64K default the
    // shared table derives from the MiniMax API; anything above is a 400.
    // DashScope は MiniMax-M2.5 を 32K の上限で提供しており、これは共有テーブルが MiniMax API から
    // 導いた既定の 64K より低い。それを超えると 400 になる。
    // 【補足】既定値・上限超え・上限内の 3 ケースで、DashScope 側（ホスト側）の上限が適用されることを確認する。
    it.each([
      ['the default', {}, 32768],
      ['an over-cap request value', { max_tokens: 64000 }, 32768],
      ['an in-cap request value', { max_tokens: 1000 }, 1000],
    ])(
      'caps MiniMax-M2.5 output at the DashScope limit for %s',
      (_t, extra, expected) => {
        expect(hello('MiniMax-M2.5', extra)['max_tokens']).toBe(expected);
      },
    );

    // 【補足】既定プロバイダーでは samplingParams の max_tokens は素通しだが、ここではホスト側の上限が
    // 絶対的な制約なので samplingParams / extra_body の値でも 32K に頭打ちする（次のテストも同様）。
    it('caps an explicit samplingParams max_tokens for MiniMax-M2.5', () => {
      const result = hello(
        'MiniMax-M2.5',
        { max_tokens: 64000 },
        gen({ samplingParams: { max_tokens: 64000 } }),
      );
      expect(result['max_tokens']).toBe(32768);
    });

    it('caps an extra_body max_tokens for MiniMax-M2.5', () => {
      const result = hello(
        'MiniMax-M2.5',
        {},
        gen({ extra_body: { max_tokens: 64000 } }),
      );
      expect(result['max_tokens']).toBe(32768);
    });

    // 【補足】max_tokens を丸めても他のパラメータは変更しない。
    it('should preserve other request parameters when limiting max_tokens', () => {
      const result = hello('qwen3-max', { max_tokens: 100000, ...sampling() });
      expect(result['max_tokens']).toBe(32768);
      expectWire(result, sampling());
    });

    it('should set high resolution flag for the coder-model model', () => {
      const result = send(
        [
          {
            role: 'user',
            content: [
              txt('Alias payload'),
              img('https://example.com/alias.png'),
            ],
          },
        ],
        { model: 'coder-model', max_tokens: 100000 },
      ) as unknown as Wire;
      // Limited to the model's 64K output limit.
      // モデルの出力上限 64K に制限される。
      // 【補足】coder-model（Qwen Code の別名モデル）はビジョン対応として扱われ、高解像度画像フラグも付く。
      expect(result['max_tokens']).toBe(65536);
      expect(result['vl_high_resolution_images']).toBe(true);
    });

    // 【補足】ストリーミングでも上限が適用され、stream フラグは保たれる。
    it('should handle streaming requests with output token limits', () => {
      const result = hello('qwen3-max', { max_tokens: 100000, stream: true });
      expect(result['max_tokens']).toBe(32768);
      expect(result['stream']).toBe(true);
    });

    // 【補足】extra_body のマージはテキスト経路・ビジョン経路の両方で行われる（次のテストがビジョン側）。
    it('should merge extra_body into the request', () => {
      const result = hello(
        'qwen3-coder-plus',
        {},
        gen({
          extra_body: {
            custom_param: 'custom_value',
            nested: { key: 'value' },
          },
        }),
      );
      expect(result['custom_param']).toBe('custom_value');
      expect(result['nested']).toEqual({ key: 'value' });
    });

    it('should merge extra_body into vision model requests', () => {
      const result = hello(
        'qwen-vl-max',
        {},
        gen({ extra_body: { custom_param: 'custom_value' } }),
      );
      expect(result['custom_param']).toBe('custom_value');
      expect(result['vl_high_resolution_images']).toBe(true);
    });

    it('should not include extra_body when not configured', () => {
      expect(hello('qwen3-coder-plus')).not.toHaveProperty('custom_param');
    });

    // 【補足】preserve_thinking（過去ターンの思考内容を保持させる DashScope 独自フラグ）は既定で true。
    // ユーザーは extra_body で false に上書きできる。
    it('should default preserve_thinking to true on the request', () => {
      expect(hello('qwen3.7-max')['preserve_thinking']).toBe(true);
    });

    it('should let user extra_body.preserve_thinking override the default', () => {
      const optOut = gen({ extra_body: { preserve_thinking: false } });
      expect(hello('qwen3.7-max', {}, optOut)['preserve_thinking']).toBe(false);
    });

    it('should default preserve_thinking to true on vision model requests', () => {
      // qwen3.7-plus is a reasoning model routed through the vision path
      // (matches VISION_MODEL_PREFIX_PATTERNS); it still needs the flag.
      // qwen3.7-plus はビジョン経路を通る推論モデル（VISION_MODEL_PREFIX_PATTERNS に一致）であり、
      // このフラグがやはり必要である。
      const result = hello('qwen3.7-plus');
      expect(result['preserve_thinking']).toBe(true);
      expect(result['vl_high_resolution_images']).toBe(true);
    });

    it('should let user extra_body.preserve_thinking override the default on vision models', () => {
      const optOut = gen({ extra_body: { preserve_thinking: false } });
      expect(hello('qwen3.7-plus', {}, optOut)['preserve_thinking']).toBe(
        false,
      );
    });

    // 【補足】tool_stream（ツール呼び出し引数をストリーミングで逐次返させる DashScope のフラグ）を
    // 自動で付ける条件の検証。条件: API キー方式で、対応モデル × DashScope の公式/MaaS/Token Plan ホスト、
    // かつストリーミングでツールが 1 つ以上あること。extra_body による明示指定が常に優先される。
    // direct(): API キー方式（USE_OPENAI）でプロバイダーを作るヘルパー。
    describe('tool_stream', () => {
      const tools = [
        {
          type: 'function',
          function: { name: 'submit', parameters: { type: 'object' } },
        },
      ];
      const streaming = { stream: true, tools };
      const direct = (config: Partial<ContentGeneratorConfig> = {}) =>
        gen({ authType: AuthType.USE_OPENAI, ...config });

      // 【補足】対応モデル × 対応ホストの組み合わせでは tool_stream: true を付ける
      // （baseUrl が undefined の場合は既定の DashScope エンドポイントが使われる）。
      it.each([
        ['qwen4-max', undefined],
        ['qwen3.8-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
        [
          'qwen3.8-max-0902',
          'https://workspace.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        ],
        [
          'qwen3.8-flash',
          'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        ],
        [
          'qwen3.7-plus',
          'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/',
        ],
      ] as const)(
        'asks %s to stream tool arguments at %s',
        (model, baseUrl) => {
          expect(
            hello(model, streaming, direct({ baseUrl }))['tool_stream'],
          ).toBe(true);
        },
      );

      // 【補足】付けないケース: 第三者モデル、非対応の旧モデル（qwen3-coder-plus）、
      // Coding Plan のホスト、DashScope 以外のカスタムゲートウェイ。
      it.each([
        [
          'vanchin/deepseek-v4-pro',
          'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        ],
        [
          'qwen3-coder-plus',
          'https://dashscope.aliyuncs.com/compatible-mode/v1',
        ],
        ['qwen3.7-plus', 'https://coding.dashscope.aliyuncs.com/v1'],
        ['qwen3.8-max', 'https://gateway.example.com/compatible-mode/v1'],
      ])('omits the default for %s at %s', (model, baseUrl) => {
        expect(hello(model, streaming, direct({ baseUrl }))).not.toHaveProperty(
          'tool_stream',
        );
      });

      // 【補足】Qwen OAuth 認証（beforeEach の既定設定）では自動付与しない。
      it('omits the default for Qwen OAuth', () => {
        expect(hello('qwen3.8-max', streaming)).not.toHaveProperty(
          'tool_stream',
        );
      });

      // 【補足】カスタムゲートウェイでも extra_body で明示すれば有効にできる。
      it('lets a custom gateway opt in explicitly', () => {
        const gateway = direct({
          baseUrl: 'https://gateway.example.com/v1',
          extra_body: { tool_stream: true },
        });
        expect(hello('qwen3.8-max', streaming, gateway)['tool_stream']).toBe(
          true,
        );
      });

      // 【補足】判定は extra_body をマージした後の実効値で行う: extra_body でモデルが第三者モデルに
      // 差し替わったり、tools が空配列にされたりした場合は付けない。
      it('checks the effective model and tools after merging extra_body', () => {
        const overrideModel = direct({
          extra_body: { model: 'vanchin/deepseek-v4-pro' },
        });
        expect(
          hello('qwen3.8-max', streaming, overrideModel),
        ).not.toHaveProperty('tool_stream');
        const dropTools = direct({ extra_body: { tools: [] } });
        expect(hello('qwen3.8-max', streaming, dropTools)).not.toHaveProperty(
          'tool_stream',
        );
      });

      // 【補足】非ストリーミング、tools 無し、tools が空配列のいずれでも付けない。
      it('leaves it out without streaming or without tools', () => {
        const api = direct();
        expect(hello('qwen3.8-max', { tools }, api)).not.toHaveProperty(
          'tool_stream',
        );
        expect(hello('qwen3.8-max', { stream: true }, api)).not.toHaveProperty(
          'tool_stream',
        );
        expect(
          hello('qwen3.8-max', { stream: true, tools: [] }, api),
        ).not.toHaveProperty('tool_stream');
      });

      // 【補足】extra_body.tool_stream: false はリクエスト側の true も含めて上書きする（ユーザー設定が最優先）。
      it('lets user extra_body.tool_stream override it', () => {
        const optOut = direct({ extra_body: { tool_stream: false } });
        expect(
          hello('qwen3.8-max', { ...streaming, tool_stream: true }, optOut)[
            'tool_stream'
          ],
        ).toBe(false);
      });
    });
  });
});

// 【補足】selectDashScopeThinkingKnob() 単体のテスト。この関数は buildRequest と同じ優先順位で
// 「実際に送られる思考ノブ」を選び、UI 側の表示（実際の送信値の説明）にも使われる。
// 優先順位の要点:
// - 層: extra_body > samplingParams > reasoning（/effort の段階）
// - 同一層内: enable_thinking: false > reasoning_effort > thinking_budget > enable_thinking: true
// - オンのスイッチ（enable_thinking: true）は下位のオフを阻止するが値は決めないので、値を持つ次の層に委ねる
// select(): モデルを qwen3.8-max に固定して呼ぶヘルパー。knob(): 期待される選択結果オブジェクトを作る。
describe('selectDashScopeThinkingKnob', () => {
  const model = 'qwen3.8-max';
  type Layer = Record<string, unknown> | undefined;
  const select = (extraBody: Layer, samplingParams: Layer, effort?: string) =>
    selectDashScopeThinkingKnob(model, extraBody, samplingParams, effort);
  const knob = (source: string, field: string, value: unknown) => ({
    source,
    field,
    value,
  });
  const HIGH_TIER = knob('reasoning', 'reasoning_effort', 'high');

  // 【補足】段階式でないモデル（qwen3-max）やモデル未指定では、どのノブがあっても undefined。
  it('returns undefined for non-tiered or missing models', () => {
    expect(
      selectDashScopeThinkingKnob(
        'qwen3-max',
        { enable_thinking: false },
        { thinking_budget: 100 },
        'high',
      ),
    ).toBeUndefined();
    expect(
      selectDashScopeThinkingKnob(
        undefined,
        { reasoning_effort: 'high' },
        undefined,
        undefined,
      ),
    ).toBeUndefined();
  });

  // 【補足】モデル名の大文字小文字を区別せずに段階式ファミリーを判定する。
  it('matches the tiered family case-insensitively', () => {
    expect(
      selectDashScopeThinkingKnob(
        'QWEN3.8-MAX-preview',
        undefined,
        undefined,
        'high',
      ),
    ).toEqual(HIGH_TIER);
  });

  // 【補足】同一層では reasoning_effort が thinking_budget より優先（extra_body 層・samplingParams 層とも）。
  it('keeps reasoning_effort over an explicit same-layer thinking_budget', () => {
    expect(
      select({ reasoning_effort: 'low', thinking_budget: 300 }, undefined),
    ).toEqual(knob('extra_body', 'reasoning_effort', 'low'));
    expect(
      select(undefined, { reasoning_effort: 'low', thinking_budget: 100 }),
    ).toEqual(knob('samplingParams', 'reasoning_effort', 'low'));
  });

  // 【補足】[テスト名, extra_body, samplingParams, effort, 期待値] で優先順位を網羅的に検証する。
  it.each([
    [
      'returns undefined when no layer carries a knob',
      undefined,
      undefined,
      undefined,
      undefined,
    ],
    [
      'falls back to the unified reasoning tier',
      undefined,
      undefined,
      'high',
      HIGH_TIER,
    ],
    [
      'lets an extra_body disable win over same-layer values and lower layers',
      { enable_thinking: false, reasoning_effort: 'low' },
      { thinking_budget: 100 },
      'high',
      knob('extra_body', 'enable_thinking', false),
    ],
    [
      'lets an extra_body budget win over lower-priority layers',
      { thinking_budget: 300 },
      { reasoning_effort: 'low' },
      'high',
      knob('extra_body', 'thinking_budget', 300),
    ],
    [
      'ignores nullish extra_body knobs',
      {
        enable_thinking: null,
        reasoning_effort: null,
        thinking_budget: undefined,
      },
      undefined,
      'high',
      HIGH_TIER,
    ],
    [
      'lets a samplingParams disable win over the reasoning tier',
      undefined,
      { enable_thinking: false },
      'high',
      knob('samplingParams', 'enable_thinking', false),
    ],
    [
      'lets a samplingParams budget win over the reasoning tier',
      undefined,
      { thinking_budget: 128 },
      'high',
      knob('samplingParams', 'thinking_budget', 128),
    ],
    [
      'lets the reasoning tier decide under a samplingParams on-switch',
      undefined,
      { enable_thinking: true },
      'high',
      HIGH_TIER,
    ],
    [
      'keeps a lone samplingParams on-switch as the selection',
      undefined,
      { enable_thinking: true },
      undefined,
      knob('samplingParams', 'enable_thinking', true),
    ],
  ])('%s', (_title, extraBody, samplingParams, effort, expected) => {
    expect(select(extraBody, samplingParams, effort)).toEqual(expected);
  });

  // 【補足】extra_body に enable_thinking: true（オンスイッチ）だけがある場合の特別扱い:
  // samplingParams の値 → reasoning の段階 → オンスイッチ自身、の順で選び、下位層のオフは無視する。
  describe('extra_body on-switch', () => {
    it.each([
      [
        'lets a samplingParams value decide',
        { thinking_budget: 200 },
        'high',
        knob('samplingParams', 'thinking_budget', 200),
      ],
      [
        'lets the reasoning tier decide when samplingParams has no value',
        undefined,
        'high',
        HIGH_TIER,
      ],
      [
        'is itself the selection when nothing below carries a value',
        undefined,
        undefined,
        knob('extra_body', 'enable_thinking', true),
      ],
      [
        'blocks a lower-priority samplingParams disable',
        { enable_thinking: false },
        'high',
        HIGH_TIER,
      ],
    ])('%s', (_title, samplingParams, effort, expected) => {
      expect(select({ enable_thinking: true }, samplingParams, effort)).toEqual(
        expected,
      );
    });
  });
});
