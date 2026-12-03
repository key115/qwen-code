/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: web-search.ts（組み込みツール web_search）の単体テスト。大きく次を検証する。
// 1. evaluateWebSearchGate(): 設定・環境変数・modelProviders・現在の認証方式から検索バックエンドを決める
//    「ゲート」。どの構成で通し（ok: true）、どの構成で拒否して利用者向け案内（notice）を出すか、
//    あるいは何も言わずに無効（silent）にするか。
//    - 明示設定（tools.webSearch.model を書く）、環境変数で宣言（WEB_SEARCH_BASE_URL 等）、
//      自動導出（何も書かず、メインモデルの DashScope 接続情報を流用）の 3 経路がある。
// 2. WebSearchTool の実行: DashScope Responses API のストリーム応答（モック）を集約し、
//    回答本文・開いたページ・候補 URL・引用ポリシー・安全フッターを LLM 向けテキストに整形すること。
//    HTTP エラー/ストリーム途中の失敗/タイムアウト/キャンセル時の扱い、部分結果の救出（salvage）も含む。
// 3. 実行時間予算（timeoutMs）・セッションあたりの回数上限（maxPerSession）・許可ホスト（allowedHosts）。
// 実ネットワークには出ず、`openai` パッケージ（OpenAI SDK）をモックして responses.create() の戻り値を差し替える。
// 本体: packages/core/src/tools/web-search.ts、web-search-dashscope.ts。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { AuthType } from '../core/contentGenerator.js';
import { ToolErrorType } from './tool-error.js';
import {
  CITATION_RULES,
  DEFAULT_WEB_SEARCH_MAX_PER_SESSION,
  DEFAULT_WEB_SEARCH_TIMEOUT_MS,
  WebSearchTool,
  evaluateWebSearchGate,
  normalizeWebSearchAllowedHosts,
  resolveWebSearchMaxPerSession,
  resolveWebSearchTimeoutMs,
} from './web-search.js';
import { generateCustomEnvKey } from '../providers/presets/custom-provider.js';
import { findProviderByCredentials } from '../providers/all-providers.js';
import { alibabaStandardProvider } from '../providers/presets/alibaba-standard.js';
import {
  TOKEN_PLAN_CHINA_BASE_URL,
  TOKEN_PLAN_ENV_KEY,
} from '../providers/presets/alibaba-token-plan.js';
import {
  CODING_PLAN_CHINA_BASE_URL,
  CODING_PLAN_ENV_KEY,
} from '../providers/presets/alibaba-coding-plan.js';
import {
  OPENROUTER_BASE_URL,
  OPENROUTER_ENV_KEY,
} from '../providers/presets/openrouter.js';

// 【補足】vi.hoisted() で、vi.mock() のファクトリ（import 時に先に実行される）から参照できるモックを用意する。
// - mockCreate: OpenAI SDK の client.responses.create()。テストごとに返すストリームを差し替える。
// - mockCtorOpts: OpenAI クライアントのコンストラクタに渡されたオプション（baseURL・ヘッダー・fetch 等）を記録する。
const mockCreate = vi.hoisted(() => vi.fn());
const mockCtorOpts = vi.hoisted(() => ({ current: undefined as unknown }));

// 【補足】`openai` パッケージの既定エクスポート（OpenAI クラス）を偽クラスに差し替える。
// DashScope の Responses API 互換エンドポイントへの通信はすべてここで止まる。
vi.mock('openai', () => ({
  default: class MockOpenAI {
    responses = { create: mockCreate };
    constructor(opts: unknown) {
      mockCtorOpts.current = opts;
    }
  },
}));

// 【補足】テスト用 API キーを入れる環境変数名と、DashScope（Alibaba Cloud Model Studio）の標準エンドポイント。
const TEST_ENV_KEY = 'WEB_SEARCH_TEST_DS_KEY';
const DASHSCOPE_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

// 【補足】makeConfig() に渡す「テストごとに変えたい設定」。
// - settings: tools.webSearch 設定（enabled / model / baseUrl / apiKeyEnv / timeoutMs / maxPerSession / allowedHosts 等）
// - models: modelProviders に登録されたモデル一覧（id・認証方式・APIキー環境変数名・baseUrl）
// - primaryModel / primaryAuthType / primaryRegistryBaseUrl: 現在選択中のメインモデル（自動導出で使う）
// - generationConfig / generationConfigSources: 環境変数だけで設定した場合の解決済み生成設定とその出所
interface ConfigOverrides {
  allowDynamicHeaderValues?: boolean;
  settings?: {
    enabled?: boolean;
    model?: string;
    webExtractor?: boolean;
    baseUrl?: string;
    apiKeyEnv?: string;
    timeoutMs?: number;
    maxPerSession?: number;
    allowedHosts?: string[];
  };
  /** Session web_search counter; one shared object per config, as on Config. （セッション内の web_search 呼び出し回数カウンター。本物の Config と同様、Config ごとに 1 つのオブジェクトを共有する） */
  sessionUsage?: { calls: number };
  models?: Array<{
    id: string;
    authType: string;
    envKey?: string;
    baseUrl?: string;
    generationConfig?: { customHeaders?: Record<string, string> };
  }>;
  /** Model id the registry currently has selected (drives the auto path). （モデルレジストリで現在選択中のモデル id。自動導出の経路はこれを基に判断する） */
  primaryModel?: string;
  primaryAuthType?: string;
  primaryRegistryBaseUrl?: string;
  /**
   * Resolved generation config, the only source for env-only setups. Mirrors
   * the real shape: a pure env configuration carries no `apiKeyEnvKey`.
   *
   * 日本語
   * 解決済みの生成設定（generation config）。環境変数だけで設定した構成では唯一の情報源になる。
   * 実物の形に合わせており、純粋に環境変数だけの構成では `apiKeyEnvKey` を持たない。
   */
  generationConfig?: {
    model?: string;
    authType?: string;
    baseUrl?: string;
    apiKeyEnvKey?: string;
    apiKey?: string;
    customHeaders?: Record<string, string>;
  };
  generationConfigSources?: Record<string, { kind: string; envKey?: string }>;
}

// 【補足】`NonNullable<T>` は undefined/null を除いた型、`[number]` は配列の要素型を取り出す書き方。
// ConfigOverrides の models 配列の 1 要素の型と、settings の型に名前を付けている。
type ModelEntry = NonNullable<ConfigOverrides['models']>[number];
type Settings = NonNullable<ConfigOverrides['settings']>;

/** The DashScope `qwen3.6-plus` entry keyed by TEST_ENV_KEY. （TEST_ENV_KEY を API キー変数とする DashScope の `qwen3.6-plus` モデル登録。overrides で一部を上書きできる） */
const dsModel = (overrides: Partial<ModelEntry> = {}): ModelEntry => ({
  id: 'qwen3.6-plus',
  authType: 'openai',
  envKey: TEST_ENV_KEY,
  baseUrl: DASHSCOPE_BASE_URL,
  ...overrides,
});

/** Env-declared settings: qwen3.6-plus at DASHSCOPE_BASE_URL via TEST_ENV_KEY. （環境変数宣言方式の設定: TEST_ENV_KEY のキーで DASHSCOPE_BASE_URL の qwen3.6-plus を使う） */
const envSettings = (overrides: Settings = {}): Settings => ({
  enabled: true,
  model: 'qwen3.6-plus',
  baseUrl: DASHSCOPE_BASE_URL,
  apiKeyEnv: TEST_ENV_KEY,
  ...overrides,
});

// 【補足】web-search.ts が参照する Config のメソッドだけを持つ偽の Config を作る。
// 本物の Config の振る舞い（同じ id のモデルを registryBaseUrl で区別する、等）を必要な範囲で再現している。
// `as unknown as Config` は部分的なオブジェクトを Config 型として扱うためのテスト用キャスト。
function makeConfig(overrides: ConfigOverrides = {}): Config {
  const sessionUsage = overrides.sessionUsage ?? { calls: 0 };
  const models = overrides.models ?? [dsModel()];
  return {
    // `settings: undefined` must mean "nothing configured" (the auto path),
    // which `??` cannot express — check for the key instead.
    // `settings: undefined` は「何も設定していない」（自動導出の経路）を意味しなければならないが、
    // `??` では undefined と「指定なし」を区別できない。そこで `in` 演算子でキーの有無を調べる。
    getWebSearchSettings: () =>
      'settings' in overrides
        ? overrides.settings
        : { enabled: true, model: 'qwen3.6-plus' },
    // The real Config disambiguates same-id entries by registry baseUrl;
    // mirror that so multi-entry tests resolve the gate-selected entry, not
    // the first (authType, id) match.
    // 本物の Config は同じ id のエントリを registryBaseUrl で区別するので、それを再現する。
    // こうしないと複数エントリのテストで、ゲートが選んだエントリではなく (authType, id) が最初に
    // 一致したものが解決されてしまう。
    getAllConfiguredModels: (authTypes?: string[]) =>
      models
        .filter((m) => !authTypes || authTypes.includes(m.authType))
        .map((m) => ({ ...m, registryBaseUrl: m.baseUrl })),
    getResolvedModelConfig: (
      authType: string,
      id: string,
      baseUrl?: string,
    ) => {
      const m = models.find(
        (mm) =>
          mm.authType === authType &&
          mm.id === id &&
          (baseUrl === undefined || mm.baseUrl === baseUrl),
      );
      return m
        ? { ...m, generationConfig: m.generationConfig ?? {} }
        : undefined;
    },
    getSessionId: () => 'session-1',
    getWebSearchSessionUsage: () => sessionUsage,
    getOutboundAllowDynamicHeaderValues: () =>
      overrides.allowDynamicHeaderValues ?? false,
    getCliVersion: () => '0.0.0-test',
    getProxy: () => undefined,
    getModel: () => overrides.primaryModel ?? 'main-model',
    getContentGeneratorConfig: () => ({ authType: 'openai' }),
    // The auto path reads the ModelsConfig view, which is populated before
    // `refreshAuth` fills in the content generator config.
    // 自動導出の経路は ModelsConfig 側の情報を読む。こちらは `refreshAuth` がコンテンツ生成設定
    // （content generator config）を埋めるより前から値が入っている。
    getCurrentAuthType: () =>
      'primaryAuthType' in overrides ? overrides.primaryAuthType : 'openai',
    getCurrentModelRegistryBaseUrl: () => overrides.primaryRegistryBaseUrl,
    getModelsConfig: () => ({
      getGenerationConfig: () => overrides.generationConfig ?? {},
      getGenerationConfigSources: () => overrides.generationConfigSources ?? {},
    }),
    getFastModel: () => undefined,
  } as unknown as Config;
}

/** Expects the gate to pass for `config`; returns the backend. （`config` でゲートが通ることを確認し、DashScope のバックエンド設定を返す） */
function passedBackend(config: Config) {
  const gate = evaluateWebSearchGate(config);
  expect(gate.ok).toBe(true);
  if (!gate.ok) throw new Error(gate.notice);
  if (gate.backend.kind !== 'dashscope') throw new Error('Expected DashScope');
  return gate.backend;
}

/** Expects the gate to turn `config` away; returns the failure. （`config` でゲートが拒否することを確認し、失敗結果（notice / silent）を返す） */
function rejectedGate(config: Config) {
  const gate = evaluateWebSearchGate(config);
  expect(gate.ok).toBe(false);
  if (gate.ok) throw new Error('gate unexpectedly passed');
  return gate;
}

// 【補足】上の 2 つを makeConfig() と組み合わせた短縮形。
const passedFor = (overrides?: ConfigOverrides) =>
  passedBackend(makeConfig(overrides));
const rejectedFor = (overrides?: ConfigOverrides) =>
  rejectedGate(makeConfig(overrides));

// 【補足】Responses API のストリーミングイベント（SSE）1 件を表す緩い型。
type StreamEvent = Record<string, unknown>;

// 【補足】イベント配列を順に返す非同期イテラブル（for await で読めるオブジェクト）を作る。
// `async *[Symbol.asyncIterator]()` は非同期ジェネレーター。SDK が返すストリームの代役になる。
function makeStream(events: StreamEvent[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

// 【補足】イベントを流した後に例外を投げる＝通信が途中で切れたストリームを模擬する。
const dyingStream = (...events: StreamEvent[]) => ({
  async *[Symbol.asyncIterator]() {
    for (const event of events) yield event;
    throw new Error('stream reset');
  },
});

// 【補足】正常終了するストリームのイベント列を組み立てる:
// response.created → 各出力項目の response.output_item.done → response.completed（最終応答と使用量）。
// status を変えると incomplete 等の終了状態も作れる。
function completedEvents(
  output: StreamEvent[],
  usage?: StreamEvent,
  status = 'completed',
): StreamEvent[] {
  return [
    { type: 'response.created' },
    ...output.map((item) => ({ type: 'response.output_item.done', item })),
    {
      type: 'response.completed',
      response: { status, output, usage },
    },
  ];
}

// 【補足】イベントを手組みするテスト用の部品。
const CREATED = { type: 'response.created' };
const done = (item: StreamEvent) => ({
  type: 'response.output_item.done',
  item,
});

// 【補足】次の responses.create() 呼び出し 1 回分の応答を予約するヘルパー。
// respond は正常終了のイベント列、respondRaw は任意のイベント列をそのまま返す。
const respond = (items: StreamEvent[], usage?: StreamEvent, status?: string) =>
  mockCreate.mockResolvedValueOnce(
    makeStream(completedEvents(items, usage, status)),
  );

const respondRaw = (events: StreamEvent[]) =>
  mockCreate.mockResolvedValueOnce(makeStream(events));

// 【補足】出力項目のサンプル。
// - SEARCH_ITEM: 検索を 1 回実行し、2 件の出典 URL を得た web_search_call
// - EXTRACTOR_ITEM: ページを開いて内容を抽出した web_extractor_call（開いたページ＝より強い根拠として扱われる）
// - messageItem / MESSAGE_ITEM: モデルの回答本文（message）
// - failedSearch: 失敗した検索呼び出し（その出典は結果に含めてはならない）
const SEARCH_ITEM = {
  type: 'web_search_call',
  status: 'completed',
  action: {
    type: 'search',
    query: 'test query',
    queries: ['test query'],
    sources: [
      { type: 'url', url: 'https://example.com/a' },
      { type: 'url', url: 'https://example.com/b' },
    ],
  },
};

const EXTRACTOR_ITEM = {
  type: 'web_extractor_call',
  status: 'completed',
  urls: ['https://example.com/a'],
  goal: 'verify facts',
  output: 'page content',
};

const messageItem = (text: string) => ({
  type: 'message',
  status: 'completed',
  content: [{ type: 'output_text', text }],
});

const MESSAGE_ITEM = messageItem('The answer is 42.');

const failedSearch = (query: string) => ({
  type: 'web_search_call',
  status: 'failed',
  action: {
    type: 'search',
    queries: [query],
    sources: [{ type: 'url', url: 'https://example.com/failed' }],
  },
});

// 【補足】ツールを組み立てて 1 回実行し、結果に content（llmContent を文字列化したもの）を足して返すヘルパー。
// `Object.assign()` は既存オブジェクトにプロパティをコピーして同じオブジェクトを返す。
async function runSearch(config = makeConfig(), query = 'test query') {
  const tool = new WebSearchTool(config);
  const invocation = tool.build({ query });
  const result = await invocation.execute(new AbortController().signal);
  return Object.assign(result, { content: result.llmContent as string });
}

/**
 * Like runSearch, but for tests with fake timers active: starts the
 * invocation, then advances time past the no-search retry backoff so the
 * attempt loop can complete.
 *
 * 日本語
 * runSearch と同様だが、偽タイマー（fake timers）を有効にしたテスト用。実行を開始してから、
 * 「検索が行われなかった」場合の再試行待ち（バックオフ）を超える時間まで時計を進め、試行ループを完了させる。
 */
async function runSearchWithRetryTimers(config: Config, query = 'test query') {
  const tool = new WebSearchTool(config);
  const invocation = tool.build({ query });
  const promise = invocation.execute(new AbortController().signal);
  await vi.advanceTimersByTimeAsync(3000);
  return promise;
}

// 【補足】各テストの前に API キー環境変数をセットし、SDK モックをリセットする。後処理で環境変数・
// vi.stubEnv の差し替え・偽タイマーを元に戻し、テスト間で状態が漏れないようにする。
beforeEach(() => {
  process.env[TEST_ENV_KEY] = 'sk-test';
  mockCreate.mockReset();
});

afterEach(() => {
  delete process.env[TEST_ENV_KEY];
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

// 【補足】既定の設定でゲートを通ったときに期待されるバックエンド設定。
const DEFAULT_BACKEND = {
  kind: 'dashscope',
  modelId: 'qwen3.6-plus',
  apiKeyEnvKey: TEST_ENV_KEY,
  baseUrl: DASHSCOPE_BASE_URL,
  webExtractor: true,
  timeoutMs: DEFAULT_WEB_SEARCH_TIMEOUT_MS,
};

// 【補足】明示設定（tools.webSearch.model）と環境変数宣言の経路でのゲート判定を検証する。
// 通す条件: DashScope 系ホスト・HTTPS・API キー環境変数が設定済み・Qwen OAuth ではない、など。
// 拒否時の notice（案内文）が原因を正しく指していることも確かめる。
describe('evaluateWebSearchGate', () => {
  it('passes with a fully configured DashScope entry', () => {
    expect(passedFor()).toEqual(DEFAULT_BACKEND);
  });

  // 【補足】webExtractor: false（ページ抽出ツールを使わない）の設定がバックエンドに反映されること。
  it('honors webExtractor: false', () => {
    const backend = passedFor({
      settings: { enabled: true, model: 'qwen3.6-plus', webExtractor: false },
    });
    expect(backend.webExtractor).toBe(false);
  });

  // 【補足】有効化だけして検索モデルを指定していなければ拒否し、「検索モデルがない」と案内すること。
  it('rejects when no model is configured', () => {
    const gate = rejectedFor({ settings: { enabled: true } });
    expect(gate.notice).toContain('no search model');
  });

  it('pins the no-model notice: the example must pass the gate', () => {
    const { notice } = rejectedFor({ settings: { enabled: true } });
    // The notice is copy-pasteable guidance: round-trip its settings.json
    // block through the gate so a typo or drift fails the suite.
    // 案内文はそのままコピーして使える手引きなので、含まれる settings.json の例をゲートに通し直して確かめる。
    // 例に誤字があったり実装とずれたりしたらテストが落ちる。
    // 【補足】手順: (1) 案内文中の最初の `{` から括弧の深さを数えて対応する `}` までを JSON として取り出す、
    // (2) その例の設定で Config を作りゲートを評価して ok になることを確かめる、
    // (3) 環境変数で設定する場合の例（ENABLE_WEB_SEARCH 等）も案内文に含まれていることを確かめる。
    const start = notice.indexOf('{');
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let end = -1;
    for (let i = start; i < notice.length; i++) {
      if (notice[i] === '{') depth++;
      else if (notice[i] === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(start);
    const example = JSON.parse(notice.slice(start, end + 1)) as {
      tools?: { webSearch?: { enabled?: boolean; model?: string } };
      modelProviders?: {
        openai?: Array<{ id?: string; baseUrl?: string; envKey?: string }>;
      };
    };
    const settings = example.tools?.webSearch;
    const entries = example.modelProviders?.openai;
    expect(settings).toBeTruthy();
    expect(settings?.enabled).toBe(true);
    expect(entries).toBeTruthy();
    if (!settings || !entries) return;
    expect(entries.every((entry) => entry.envKey === 'DASHSCOPE_API_KEY')).toBe(
      true,
    );
    expect(entries.every((entry) => entry.baseUrl === DASHSCOPE_BASE_URL)).toBe(
      true,
    );
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-test');
    const oracle = evaluateWebSearchGate(
      makeConfig({
        settings,
        models: entries.map((entry) => ({
          id: entry.id ?? '',
          authType: 'openai',
          envKey: entry.envKey,
          baseUrl: entry.baseUrl,
        })),
      }),
    );
    if (!oracle.ok) {
      throw new Error(`notice example failed the gate: ${oracle.notice}`);
    }
    expect(notice).toContain(
      `ENABLE_WEB_SEARCH=true WEB_SEARCH_MODEL=${settings.model}`,
    );
    expect(notice).toContain(`(recommended: ${settings.model})`);
    expect(notice).toContain(`WEB_SEARCH_BASE_URL=${DASHSCOPE_BASE_URL}`);
    expect(notice).toContain('WEB_SEARCH_API_KEY');
  });

  // 【補足】設定したモデル名がどの登録モデルにも一致しなければ拒否すること。
  it('rejects a selector that matches no configured model', () => {
    const gate = rejectedFor({
      settings: { enabled: true, model: 'qwen3.9-mega' },
    });
    expect(gate.notice).toContain('does not match any model');
  });

  // 【補足】Qwen OAuth のモデルでは DashScope 検索用の API キーが無いので拒否すること。
  it('rejects a Qwen OAuth entry', () => {
    const gate = rejectedFor({
      settings: { enabled: true, model: 'qwen3.6-plus' },
      models: [{ id: 'qwen3.6-plus', authType: 'qwen-oauth' }],
    });
    expect(gate.notice).toContain('OAuth');
  });

  // 【補足】DashScope 以外のエンドポイント（例: OpenAI）は検索ツールを提供しないので拒否すること。
  it('rejects a non-DashScope endpoint', () => {
    const gate = rejectedFor({
      models: [dsModel({ baseUrl: 'https://api.openai.com/v1' })],
    });
    expect(gate.notice).toContain('non-DashScope');
  });

  it('rejects a plain-http DashScope host, naming HTTPS as the fix', () => {
    // The side request carries a bearer API key: the https-only guard must
    // reject a DashScope hostname over plaintext HTTP, and the notice must
    // blame the protocol, not the provider.
    // 検索用の追加リクエストは Bearer の API キーを運ぶので、HTTPS 限定の防御が平文 HTTP の DashScope ホストを
    // 拒否しなければならない。案内文はプロバイダーではなくプロトコル（http）を原因として示すこと。
    const { notice } = rejectedFor({
      models: [
        dsModel({
          baseUrl: 'http://dashscope.aliyuncs.com/compatible-mode/v1',
        }),
      ],
    });
    expect(notice).toContain('https://');
    expect(notice).not.toContain('non-DashScope');
  });

  // 【補足】API キーの環境変数名（envKey）が無いモデル登録では拒否すること。
  it('rejects an entry without envKey', () => {
    const gate = rejectedFor({
      models: [
        {
          id: 'qwen3.6-plus',
          authType: 'openai',
          baseUrl: DASHSCOPE_BASE_URL,
        },
      ],
    });
    expect(gate.notice).toContain('envKey');
  });

  // 【補足】API キーの環境変数が未設定、または空白だけの場合も拒否し、変数名を案内すること。
  it('rejects when the key env var is unset', () => {
    delete process.env[TEST_ENV_KEY];
    expect(rejectedFor().notice).toContain(TEST_ENV_KEY);
  });

  it('rejects a whitespace-only key env var as unset', () => {
    process.env[TEST_ENV_KEY] = '   ';
    expect(rejectedFor().notice).toContain(TEST_ENV_KEY);
  });

  // 【補足】同じモデル id のエントリが複数あるとき、使えるもの（DashScope + API キーあり）を選ぶこと。
  it('prefers a usable entry when several modelProviders entries share the model id', () => {
    const backend = passedFor({
      models: [
        // Force-sorted-first OAuth entry and a non-DashScope twin must not
        // shadow the usable DashScope entry with the same id.
        // 先頭に並ぶ OAuth のエントリや DashScope 以外の同名エントリが、同じ id の使える DashScope エントリを
        // 覆い隠してはならない。
        { id: 'qwen3.6-plus', authType: 'qwen-oauth' },
        dsModel({ baseUrl: 'https://api.openai.com/v1' }),
        dsModel(),
      ],
    });
    expect(backend.baseUrl).toBe(DASHSCOPE_BASE_URL);
  });

  // 【補足】ここから環境変数宣言の経路（baseUrl と apiKeyEnv を tools.webSearch 側で直接指定）。
  // modelProviders に何も無くても、それだけでゲートを通ること。
  it('accepts an env-declared backend without any modelProviders entry', () => {
    expect(passedFor({ settings: envSettings(), models: [] })).toEqual(
      DEFAULT_BACKEND,
    );
  });

  it('env-declared backend takes precedence over modelProviders resolution', () => {
    const intl = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
    // A conflicting modelProviders entry must be ignored in env mode.
    // 環境変数宣言モードでは、食い違う modelProviders のエントリを無視しなければならない。
    const backend = passedFor({ settings: envSettings({ baseUrl: intl }) });
    expect(backend.baseUrl).toBe(intl);
  });

  // 【補足】環境変数宣言の baseUrl が DashScope 以外なら拒否し、WEB_SEARCH_BASE_URL を案内すること。
  it('rejects a non-DashScope env-declared base URL', () => {
    const gate = rejectedFor({
      settings: envSettings({ baseUrl: 'https://api.openai.com/v1' }),
    });
    expect(gate.notice).toContain('WEB_SEARCH_BASE_URL');
  });

  it('strips an authType prefix from the selector on the env-declared path', () => {
    // A selector written for the modelProviders path ("openai:<id>", as our
    // own OAuth notice suggests) must not be sent verbatim to DashScope when
    // WEB_SEARCH_BASE_URL overrides the backend.
    // 環境変数宣言（WEB_SEARCH_BASE_URL）でバックエンドを上書きする場合、modelProviders 経路向けに書かれた
    // モデル指定（自前の OAuth 案内が勧める "openai:<id>" 形式）をそのまま DashScope に送ってはならない
    // （認証方式の接頭辞を外す）。
    const backend = passedFor({
      settings: envSettings({ model: 'openai:qwen3.6-plus' }),
    });
    expect(backend.modelId).toBe('qwen3.6-plus');
  });

  // 【補足】環境変数宣言でも平文 HTTP は拒否し、原因を https として案内すること。
  it('rejects a plain-http env-declared base URL, naming HTTPS as the fix', () => {
    const { notice } = rejectedFor({
      settings: envSettings({
        baseUrl: 'http://dashscope.aliyuncs.com/compatible-mode/v1',
      }),
    });
    expect(notice).toContain('https://');
    expect(notice).not.toContain('not a DashScope-compatible');
  });

  // 【補足】指定した API キー環境変数が未設定なら、その変数名を案内して拒否すること。
  it('rejects an env-declared backend whose key variable is unset', () => {
    const gate = rejectedFor({
      settings: envSettings({ apiKeyEnv: 'WS_E2E_UNSET_KEY_VAR' }),
    });
    expect(gate.notice).toContain('WS_E2E_UNSET_KEY_VAR');
  });

  // 【補足】'fast' のようなモデル別名が解決できなければ拒否すること。
  it('rejects an env-declared backend when the selector cannot be resolved', () => {
    const gate = rejectedFor({ settings: envSettings({ model: 'fast' }) });
    expect(gate.notice).toContain('could not be resolved');
  });

  // 【補足】ここからホスト判定。DashScope の地域別エンドポイント・Token Plan・社内ゲートウェイ・
  // QwenCloud の各ホストを受け入れること。
  it('accepts the US regional and Token Plan MaaS endpoints', () => {
    for (const baseUrl of [
      'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    ]) {
      passedFor({ models: [dsModel({ baseUrl })] });
    }
  });

  it('accepts internal Alibaba gateway hosts', () => {
    passedFor({
      models: [dsModel({ baseUrl: 'https://gw.some-team.alibaba-inc.com/v1' })],
    });
  });

  it('accepts the QwenCloud pay-as-you-go and Token Plan MaaS endpoints', () => {
    for (const baseUrl of [
      'https://maas.qianwenaiapi.com/compatible-mode/v1',
      'https://maas.qwencloudapi.com/compatible-mode/v1',
      'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    ]) {
      passedFor({ models: [dsModel({ baseUrl })] });
    }
  });

  it('rejects lookalike hosts around the QwenCloud suffixes', () => {
    // The gate matches hostname === suffix or a dot-anchored subdomain, so an
    // appended suffix, a forged prefix, or userinfo smuggling must not pass.
    // ゲートは「ホスト名が接尾辞と完全一致」または「ドット区切りのサブドメイン」だけを認めるので、
    // 接尾辞の後ろに付け足したもの（.evil.com）、前に偽装文字を付けたもの（evilmaas.）、
    // URL の userinfo 部分（@ の前）にホスト名を紛れ込ませたものは通してはならない（API キー漏洩対策）。
    for (const baseUrl of [
      'https://maas.qianwenaiapi.com.evil.com/compatible-mode/v1',
      'https://evilmaas.qwencloudapi.com/compatible-mode/v1',
      'https://maas.qianwenaiapi.com@evil.com/compatible-mode/v1',
    ]) {
      const gate = rejectedFor({ models: [dsModel({ baseUrl })] });
      expect(gate.notice).toContain('non-DashScope');
    }
  });
});

// 【補足】Qwen Subscription（会員認証）でログインしている場合のゲート判定。
describe('subscription web search gate', () => {
  // 【補足】会員認証なら、検索用 API キーを別途用意しなくても qwen-subscription バックエンドで通ること。
  // DEV 環境変数の有無・値によって判定が変わらないことも確認する。
  it.each([undefined, 'false', 'true'])(
    'uses membership credentials without a separate search key when DEV=%s',
    (dev) => {
      vi.stubEnv('DEV', false);
      if (dev === undefined) delete process.env['DEV'];
      else process.env['DEV'] = dev;
      expect(
        evaluateWebSearchGate(
          makeConfig({
            settings: undefined,
            primaryAuthType: AuthType.QWEN_SUBSCRIPTION,
          }),
        ),
      ).toEqual({
        ok: true,
        backend: {
          kind: 'qwen-subscription',
          timeoutMs: DEFAULT_WEB_SEARCH_TIMEOUT_MS,
        },
      });
    },
  );

  // 【補足】会員認証でも、enabled: false なら静かに無効（silent）にし、DashScope の検索設定を明示していれば
  // そちら（dashscope）を優先すること。
  it('respects explicit disabling and a separate DashScope search configuration', () => {
    vi.stubEnv('DEV', false);
    delete process.env['DEV'];
    vi.stubEnv(TEST_ENV_KEY, 'sk-search');
    expect(
      rejectedFor({
        settings: { enabled: false },
        primaryAuthType: AuthType.QWEN_SUBSCRIPTION,
      }).silent,
    ).toBe(true);
    expect(
      passedFor({
        settings: envSettings(),
        primaryAuthType: AuthType.QWEN_SUBSCRIPTION,
      }).kind,
    ).toBe('dashscope');
  });
});

// 【補足】自動導出（tools.webSearch に何も書いていない場合）のテスト群。
// メインモデルが DashScope 系（Standard API Key / Token Plan / 社内ホスト等）で API キーも使えるなら、
// その接続情報を流用し、検索専用モデル（qwen3.8-flash）で検索バックエンドを自動で作る。
// 条件を満たさない場合は案内も出さずに静かに無効（silent: true）にする。利用者が頼んでいない機能の
// エラーを毎回見せないため。プリセット（packages/core/src/providers/presets/）の宣言による「拒否（veto）」も検証する。
describe('evaluateWebSearchGate auto derivation', () => {
  // 【補足】テストで使う代表的なモデル登録。プリセット定義から baseUrl・envKey を取るので、
  // プリセット側が変わってもテストが追従する。
  // STANDARD: Alibaba Standard API Key / TOKEN_PLAN: Token Plan / CODING_PLAN: Coding Plan（検索非対応）/
  // OPENROUTER: 第三者プロバイダー（DashScope ではない）
  const standardBaseUrls = alibabaStandardProvider.baseUrl;
  if (!Array.isArray(standardBaseUrls)) {
    throw new Error('Standard provider must declare regional base URLs');
  }
  if (typeof alibabaStandardProvider.envKey !== 'string') {
    throw new Error('Standard provider must declare a fixed env key');
  }
  const STANDARD = {
    id: 'qwen3.6-plus',
    authType: AuthType.USE_OPENAI,
    envKey: alibabaStandardProvider.envKey,
    baseUrl: standardBaseUrls[0].url,
  };
  const TOKEN_PLAN = {
    id: 'qwen3.7-plus',
    authType: AuthType.USE_OPENAI,
    envKey: TOKEN_PLAN_ENV_KEY,
    baseUrl: TOKEN_PLAN_CHINA_BASE_URL,
  };
  const CODING_PLAN = {
    id: 'qwen3-coder-plus',
    authType: AuthType.USE_OPENAI,
    envKey: CODING_PLAN_ENV_KEY,
    baseUrl: CODING_PLAN_CHINA_BASE_URL,
  };
  const OPENROUTER = {
    id: 'z-ai/glm-4.5-air:free',
    authType: AuthType.USE_OPENAI,
    envKey: OPENROUTER_ENV_KEY,
    baseUrl: OPENROUTER_BASE_URL,
  };

  /** Config with nothing under tools.webSearch: the auto path. （tools.webSearch が空の Config ＝自動導出の経路） */
  const autoConfig = (
    models: ConfigOverrides['models'],
    primaryModel: string,
    extra: Partial<ConfigOverrides> = {},
  ) => makeConfig({ settings: undefined, models, primaryModel, ...extra });

  /** Auto path with `entry` as the only, primary model and its key set to `key`. （`entry` を唯一のメインモデルとし、その API キー環境変数に `key` をセットした自動導出の Config） */
  const autoFor = (
    entry: ModelEntry & { envKey: string },
    key: string,
    extra?: Partial<ConfigOverrides>,
  ) => {
    vi.stubEnv(entry.envKey, key);
    return autoConfig([entry], entry.id, extra);
  };

  /** The auto path with only a resolved generation config (no entries). （モデル登録が無く、解決済み生成設定だけがある自動導出の Config。環境変数だけで設定した利用者を想定） */
  const generationOnly = (
    generationConfig: ConfigOverrides['generationConfig'],
    generationConfigSources?: ConfigOverrides['generationConfigSources'],
    primaryModel = 'env-model',
  ) =>
    autoConfig([], primaryModel, {
      generationConfig,
      ...(generationConfigSources && { generationConfigSources }),
    });

  /** `entry` (key set to `key`) as the only, primary model under `settings`. （`settings` を明示したうえで `entry` を唯一のメインモデルにした Config） */
  const explicitWith = (
    settings: Settings,
    entry: ModelEntry & { envKey: string } = STANDARD,
    key = 'sk-standard',
  ) => {
    vi.stubEnv(entry.envKey, key);
    return makeConfig({ settings, models: [entry], primaryModel: entry.id });
  };

  // 【補足】API キーの出所が settings.json の直書き（リテラル）であることを表すメタデータ。
  const settingsSource = { apiKey: { kind: 'settings' } };

  it('carries a configured budget on the automatic path', () => {
    // A budget-only setting must not turn the automatic path into an
    // explicit one.
    // 時間予算（timeoutMs）だけの設定で、自動導出の経路が明示設定の経路に切り替わってはならない。
    const backend = passedBackend(
      autoFor(STANDARD, 'sk-standard', { settings: { timeoutMs: 90_000 } }),
    );
    expect(backend.timeoutMs).toBe(90_000);
  });

  // 【補足】範囲外の時間予算（0）は既定値に正規化されること。
  it('normalizes an out-of-range budget on the automatic path', () => {
    const gate = evaluateWebSearchGate(
      autoFor(STANDARD, 'sk-standard', { settings: { timeoutMs: 0 } }),
    );
    expect(gate.ok && gate.backend.timeoutMs).toBe(
      DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    );
  });

  // 【補足】Standard API Key のモデル登録から、同じエンドポイント・同じキーでバックエンドを導出すること。
  it('derives the backend from a Standard API Key entry', () => {
    expect(
      findProviderByCredentials(STANDARD.baseUrl, STANDARD.envKey)?.id,
    ).toBe('alibabaStandard');
    expect(passedBackend(autoFor(STANDARD, 'sk-standard'))).toEqual({
      kind: 'dashscope',
      // Not the primary model id: the search runs on the documented
      // search model at the same endpoint.
      // メインモデルの id ではない: 検索は同じエンドポイント上の、ドキュメントに記載された検索用モデルで行う。
      modelId: 'qwen3.8-flash',
      apiKeyEnvKey: STANDARD.envKey,
      baseUrl: STANDARD.baseUrl,
      webExtractor: true,
      timeoutMs: DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    });
  });

  // 【補足】Token Plan のモデル登録からも導出できること。
  it('derives the backend from a Token Plan entry', () => {
    expect(
      findProviderByCredentials(TOKEN_PLAN.baseUrl, TOKEN_PLAN.envKey)?.id,
    ).toBe('token-plan');
    const backend = passedBackend(autoFor(TOKEN_PLAN, 'sk-token-plan'));
    expect(backend.baseUrl).toBe(TOKEN_PLAN.baseUrl);
    expect(backend.modelId).toBe('qwen3.8-flash');
  });

  it('derives the backend for a workspace-specific Token Plan host', () => {
    // Preset matching compares base URLs exactly, so a workspace endpoint
    // matches no preset and must be adopted by the host check instead.
    // プリセットとの照合は baseUrl の完全一致なので、ワークスペース専用のエンドポイントはどのプリセットにも
    // 一致しない。その場合はホスト判定（DashScope 系ホストか）で受け入れなければならない。
    const workspace = {
      id: 'qwen3.7-plus',
      authType: 'openai',
      envKey: 'WS_WORKSPACE_KEY',
      baseUrl:
        'https://llm-1yxl3y53fm8pcr4z.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    };
    const backend = passedBackend(autoFor(workspace, 'sk-workspace'));
    expect(backend.baseUrl).toBe(workspace.baseUrl);
    expect(backend.apiKeyEnvKey).toBe(workspace.envKey);
  });

  // 【補足】プリセットを使わず手書きした DashScope のモデル登録からも導出できること。
  it('derives the backend for a hand-written DashScope entry', () => {
    const handWritten = {
      id: 'my-model',
      authType: 'openai',
      envKey: 'MY_DASHSCOPE_KEY',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    };
    passedBackend(autoFor(handWritten, 'sk-hand-written'));
  });

  it('derives the backend for a custom-provider entry on a DashScope host', () => {
    // The custom provider matches any endpoint the user typed in, so it must
    // not veto an endpoint the host check would otherwise accept.
    // カスタムプロバイダーは利用者が入力した任意のエンドポイントに一致するので、ホスト判定なら受け入れる
    // エンドポイントを拒否（veto）してはならない。
    const custom = {
      id: 'my-model',
      authType: 'openai',
      envKey: generateCustomEnvKey(AuthType.USE_OPENAI, DASHSCOPE_BASE_URL),
      baseUrl: DASHSCOPE_BASE_URL,
    };
    const backend = passedBackend(autoFor(custom, 'sk-custom'));
    expect(backend.apiKeyEnvKey).toBe(custom.envKey);
  });

  it('derives the backend from an env-only generation config', () => {
    // The resolver carries the env value plus its source metadata, but no
    // apiKeyEnvKey. The source keeps searches following key rotation.
    // リゾルバーは環境変数の値とその出所のメタデータを持つが、apiKeyEnvKey は持たない。出所
    // （どの環境変数か）を使えば、キーが差し替えられても検索は新しいキーに追従できる。
    // 【補足】そのため期待値は「apiKeyEnvKey = OPENAI_API_KEY、apiKey（値の直書き）は無し」になる。
    vi.stubEnv('OPENAI_API_KEY', 'sk-env-only');
    const backend = passedBackend(
      generationOnly(
        {
          model: 'env-model',
          authType: 'openai',
          baseUrl: DASHSCOPE_BASE_URL,
          apiKey: 'sk-env-only',
        },
        { apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' } },
      ),
    );
    expect(backend.baseUrl).toBe(DASHSCOPE_BASE_URL);
    expect(backend.apiKeyEnvKey).toBe('OPENAI_API_KEY');
    expect(backend.apiKey).toBeUndefined();
  });

  // 【補足】キーの出所が CLI 引数（環境変数ではない）の場合は、キーの値そのもの（apiKey）を引き継ぐこと。
  it('carries a literal primary-model credential into the derived backend', () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    const backend = passedBackend(
      generationOnly(
        {
          model: 'env-model',
          authType: AuthType.USE_OPENAI,
          baseUrl: DASHSCOPE_BASE_URL,
          apiKey: 'sk-cli-literal',
        },
        { apiKey: { kind: 'cli' } },
      ),
    );
    expect(backend.apiKey).toBe('sk-cli-literal');
    expect(backend.apiKeyEnvKey).toBeUndefined();
  });

  // 【補足】生成設定に apiKeyEnvKey があればそれを使うこと。
  it('uses the generation config env key when deriving a backend', () => {
    vi.stubEnv('PLAN_KEY', 'sk-plan');
    const backend = passedBackend(
      generationOnly({
        model: 'env-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: DASHSCOPE_BASE_URL,
        apiKeyEnvKey: 'PLAN_KEY',
      }),
    );
    expect(backend.apiKeyEnvKey).toBe('PLAN_KEY');
  });

  // 【補足】宣言された環境変数が空でも、settings.json に直書きされたキーがあればそれを使うこと。
  it('uses a literal credential when a declared env key is unset', () => {
    const backend = passedBackend(
      autoFor(STANDARD, '', {
        primaryRegistryBaseUrl: STANDARD.baseUrl,
        generationConfig: {
          model: STANDARD.id,
          authType: AuthType.USE_OPENAI,
          baseUrl: STANDARD.baseUrl,
          apiKeyEnvKey: STANDARD.envKey,
          apiKey: 'sk-settings-literal',
        },
        generationConfigSources: settingsSource,
      }),
    );
    expect(backend.apiKey).toBe('sk-settings-literal');
    expect(backend.apiKeyEnvKey).toBeUndefined();
  });

  // 【補足】生成設定のカスタムヘッダー（例: ワークスペース指定ヘッダー）を検索リクエストにも引き継ぐこと。
  it('forwards custom headers from an env-only generation config', () => {
    const customHeaders = { 'X-DashScope-WorkSpace': 'llm-xyz' };
    const backend = passedBackend(
      generationOnly(
        {
          model: 'env-model',
          authType: AuthType.USE_OPENAI,
          baseUrl:
            'https://llm-xyz.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          apiKey: 'sk-workspace',
          customHeaders,
        },
        settingsSource,
      ),
    );
    expect(backend.customHeaders).toEqual(customHeaders);
  });

  // 【補足】webExtractor: false の指定は導出されたバックエンドにも反映されること。
  it('keeps auto-derived web extraction disabled when requested', () => {
    const backend = passedBackend(explicitWith({ webExtractor: false }));
    expect(backend.webExtractor).toBe(false);
  });

  // 【補足】モデル登録側の generationConfig.customHeaders も引き継ぐこと。
  it('forwards custom headers from the selected provider entry', () => {
    const model = {
      ...STANDARD,
      generationConfig: { customHeaders: { 'X-Gateway-Route': 'ds' } },
    };
    const backend = passedBackend(autoFor(model, 'sk-standard'));
    expect(backend.customHeaders).toEqual({ 'X-Gateway-Route': 'ds' });
  });

  // 【補足】同じモデル id の登録が複数あるときは、レジストリで選択中の baseUrl のものを使うこと。
  it('uses the registry-selected entry when model ids are duplicated', () => {
    const intl = {
      ...STANDARD,
      envKey: 'DASHSCOPE_INTL_KEY',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    };
    vi.stubEnv(STANDARD.envKey, 'sk-standard');
    vi.stubEnv(intl.envKey, 'sk-intl');
    const backend = passedBackend(
      autoConfig([STANDARD, intl], STANDARD.id, {
        primaryRegistryBaseUrl: intl.baseUrl,
      }),
    );
    expect(backend.baseUrl).toBe(intl.baseUrl);
  });

  // 【補足】選択中のエントリにキー変数が無い場合でも、キーを持つ別エントリ（兄弟）に乗り換えず、
  // 選択中の生成設定（直書きキー）を使うこと。意図しないアカウント・エンドポイントで課金しないため。
  it('falls back to the selected generation config instead of a keyed sibling', () => {
    const selected = { ...STANDARD, envKey: undefined };
    const sibling = {
      ...STANDARD,
      envKey: 'DASHSCOPE_INTL_KEY',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    };
    vi.stubEnv(sibling.envKey, 'sk-intl');
    const backend = passedBackend(
      autoConfig([selected, sibling], selected.id, {
        primaryRegistryBaseUrl: selected.baseUrl,
        generationConfig: {
          model: selected.id,
          authType: AuthType.USE_OPENAI,
          baseUrl: selected.baseUrl,
          apiKey: 'sk-selected',
        },
        generationConfigSources: settingsSource,
      }),
    );
    expect(backend.baseUrl).toBe(selected.baseUrl);
    expect(backend.apiKey).toBe('sk-selected');
  });

  // 【補足】認証方式がまだ決まっていない段階では、他の認証方式の登録を探し回らずに静かに無効にすること。
  it('does not scan other auth types before authentication is selected', () => {
    const gate = rejectedGate(
      autoFor(STANDARD, 'sk-standard', { primaryAuthType: undefined }),
    );
    expect(gate.silent).toBe(true);
  });

  // 【補足】ただし、認証方式が未確定でも選択中の生成設定があれば、それで導出できること。
  it('still uses the selected generation config before authentication is resolved', () => {
    const backend = passedBackend(
      autoConfig([STANDARD], STANDARD.id, {
        primaryAuthType: undefined,
        generationConfig: {
          model: STANDARD.id,
          authType: AuthType.USE_OPENAI,
          baseUrl: STANDARD.baseUrl,
          apiKey: 'sk-selected',
        },
        generationConfigSources: settingsSource,
      }),
    );
    expect(backend.baseUrl).toBe(STANDARD.baseUrl);
    expect(backend.apiKey).toBe('sk-selected');
  });

  // 【補足】プリセットに無い社内 Alibaba ホストも自動導出で受け入れること。
  it('accepts a non-preset internal Alibaba host on the automatic path', () => {
    const internal = {
      id: 'internal-model',
      authType: AuthType.USE_OPENAI,
      envKey: 'INTERNAL_MODEL_KEY',
      baseUrl: 'https://gw.some-team.alibaba-inc.com/v1',
    };
    const backend = passedBackend(autoFor(internal, 'sk-internal'));
    expect(backend.baseUrl).toBe(internal.baseUrl);
  });

  // 【補足】ホストが許可範囲でも、メインモデルが Anthropic 形式など OpenAI 互換でなければ静かに無効にすること。
  it('rejects a non-OpenAI primary provider on an accepted host', () => {
    const anthropic = {
      id: 'shared-model',
      authType: AuthType.USE_ANTHROPIC,
      envKey: 'IDEALAB_OPUS_API_KEY',
      baseUrl: 'https://idealab.alibaba-inc.com/api/anthropic',
    };
    const gate = rejectedGate(
      autoFor(anthropic, 'sk-anthropic', {
        primaryAuthType: AuthType.USE_ANTHROPIC,
      }),
    );
    expect(gate.silent).toBe(true);
  });

  // 【補足】同じモデル id の登録が複数あるときは、メインの認証方式で絞り込むこと（ここでは Anthropic なので無効）。
  it('uses the primary auth type to disambiguate duplicate model ids', () => {
    const anthropic = {
      id: STANDARD.id,
      authType: AuthType.USE_ANTHROPIC,
      envKey: 'ANTHROPIC_GATEWAY_KEY',
      baseUrl: 'https://gateway.aliyun-inc.com/anthropic',
    };
    vi.stubEnv(STANDARD.envKey, 'sk-standard');
    vi.stubEnv(anthropic.envKey, 'sk-anthropic');
    const gate = rejectedGate(
      autoConfig([STANDARD, anthropic], STANDARD.id, {
        primaryAuthType: AuthType.USE_ANTHROPIC,
      }),
    );
    expect(gate.silent).toBe(true);
  });

  // 【補足】Qwen OAuth のトークンを流用して検索用の追加リクエストを作ることは決してしない。
  it('never derives a side request from Qwen OAuth credentials', () => {
    const oauth = {
      id: 'qwen3.6-plus',
      authType: AuthType.QWEN_OAUTH,
      envKey: 'API_KEY',
      baseUrl: DASHSCOPE_BASE_URL,
    };
    const gate = rejectedGate(
      autoFor(oauth, 'oauth-token', { primaryAuthType: AuthType.QWEN_OAUTH }),
    );
    expect(gate.silent).toBe(true);
  });

  // 【補足】出所の環境変数が空なら、古い値（stale）が残っていても使わずに静かに無効にすること。
  it('stays silently off when the env-only key variable is unset', () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    const gate = rejectedGate(
      generationOnly(
        {
          model: 'env-model',
          authType: 'openai',
          baseUrl: DASHSCOPE_BASE_URL,
          apiKey: 'stale-env-value',
        },
        { apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' } },
      ),
    );
    expect(gate.silent).toBe(true);
  });

  // 【補足】環境変数だけの構成でも、DashScope 以外のホストなら静かに無効にすること。
  it('stays silently off for an env-only config on a non-DashScope host', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-env-only');
    const gate = rejectedGate(
      generationOnly({
        model: 'env-model',
        authType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
      }),
    );
    expect(gate.silent).toBe(true);
  });

  it('stays silently off on a Coding Plan entry', () => {
    // The preset matches but declares no backend: the endpoint has not been
    // verified to serve the Responses API search tools.
    // プリセットには一致するが、そのプリセットは検索バックエンドを宣言していない: このエンドポイントが
    // Responses API の検索ツールを提供することはまだ確認されていない。
    const config = autoFor(CODING_PLAN, 'sk-sp-coding');
    expect(
      findProviderByCredentials(CODING_PLAN.baseUrl, CODING_PLAN.envKey)?.id,
    ).toBe('coding-plan');
    expect(rejectedGate(config).silent).toBe(true);
  });

  // 【補足】Coding Plan のホストを手書きで登録した場合（国際版・中国版）も静かに無効にすること。
  it('stays silently off on a hand-written Coding Plan host', () => {
    const handWritten = {
      id: 'my-model',
      authType: 'openai',
      envKey: 'MY_CODING_KEY',
      baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1',
    };
    const gate = rejectedGate(autoFor(handWritten, 'sk-sp-hand-written'));
    expect(gate.silent).toBe(true);
  });

  it('stays silently off on a hand-written China Coding Plan host', () => {
    const handWritten = {
      id: 'my-model',
      authType: AuthType.USE_OPENAI,
      envKey: 'MY_CODING_KEY',
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
    };
    const gate = rejectedGate(autoFor(handWritten, 'sk-sp-hand-written'));
    expect(gate.silent).toBe(true);
  });

  // 【補足】ホスト判定では受け入れる社内ホストでも、プリセット（idealab）が「検索バックエンドなし」と宣言していれば拒否すること。
  it('honors a preset veto even when its host would otherwise be accepted', () => {
    const idealab = {
      id: 'qwen3.6-plus',
      authType: AuthType.USE_OPENAI,
      envKey: 'IDEALAB_API_KEY',
      baseUrl: 'https://idealab.alibaba-inc.com/api/openai/v1',
    };
    expect(rejectedGate(autoFor(idealab, 'sk-idealab')).notice).toContain(
      'provider "idealab" declares no built-in web search backend',
    );
  });

  // 【補足】末尾スラッシュや別のキー変数名など、表記が少し違ってもプリセットの拒否が効くこと。
  it.each([
    [CODING_PLAN.baseUrl + '/', 'ALT_CODING_KEY'],
    ['https://idealab.alibaba-inc.com/api/openai/v1/', 'ALT_IDEALAB_KEY'],
  ])(
    'honors an endpoint preset veto despite credential formatting: %s',
    (baseUrl, envKey) => {
      const entry = {
        id: 'qwen3.6-plus',
        authType: AuthType.USE_OPENAI,
        envKey,
        baseUrl,
      };
      expect(rejectedGate(autoFor(entry, 'sk-test')).silent).toBe(true);
    },
  );

  // 【補足】キーが直書き（リテラル）の場合でも、エンドポイントのプリセットによる拒否が効くこと。
  it('honors an endpoint preset veto for a literal credential', () => {
    const gate = rejectedGate(
      generationOnly(
        {
          model: 'qwen3.6-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://idealab.alibaba-inc.com/api/openai/v1',
          apiKey: 'sk-literal',
        },
        settingsSource,
        'qwen3.6-plus',
      ),
    );
    expect(gate.silent).toBe(true);
  });

  // 【補足】名前が似ているだけの未検証プロキシホストを、検索対応とみなさないこと。
  it.each([
    'https://qwen-gw.alicloudapi.com/v1',
    'https://dashscope-proxy.example.com/v1',
  ])(
    'does not assume an unverified proxy host serves search: %s',
    (baseUrl) => {
      const proxy = {
        id: 'qwen3.6-plus',
        authType: AuthType.USE_OPENAI,
        envKey: 'PROXY_KEY',
        baseUrl,
      };
      expect(rejectedGate(autoFor(proxy, 'sk-proxy')).silent).toBe(true);
    },
  );

  // 【補足】baseUrl に埋め込まれた認証情報（user:sk-secret@）を案内文に出さないこと（秘密情報の漏洩防止）。
  it('does not expose credentials embedded in an unsupported base URL', () => {
    const unsafe = {
      id: 'qwen3.6-plus',
      authType: AuthType.USE_OPENAI,
      envKey: 'UNSAFE_URL_KEY',
      baseUrl: 'https://user:sk-secret@api.openai.com/v1',
    };
    expect(rejectedGate(autoFor(unsafe, 'sk-env')).notice).not.toContain(
      'sk-secret',
    );
  });

  // 【補足】メインモデルが第三者プロバイダー（OpenRouter）なら、別に DashScope の登録があってもそちらへ
  // 乗り換えず静かに無効にすること。利用者が選んでいないアカウントのキーを勝手に使わないため。
  it('stays silently off on a third-party provider, without falling back to another DashScope entry', () => {
    vi.stubEnv(OPENROUTER.envKey, 'sk-or');
    vi.stubEnv(STANDARD.envKey, 'sk-standard');
    expect(
      findProviderByCredentials(OPENROUTER.baseUrl, OPENROUTER.envKey)?.id,
    ).toBe('openrouter');
    const gate = rejectedGate(
      autoConfig([STANDARD, OPENROUTER], OPENROUTER.id),
    );
    expect(gate.silent).toBe(true);
  });

  // 【補足】キー変数が空・平文 HTTP・明示的な無効化（enabled: false）のときは静かに無効にすること。
  it('stays silently off when the entry key variable is unset', () => {
    expect(rejectedGate(autoFor(STANDARD, '')).silent).toBe(true);
  });

  it('stays silently off on a plaintext-HTTP DashScope host', () => {
    const insecure = {
      id: 'my-model',
      authType: 'openai',
      envKey: 'MY_INSECURE_KEY',
      baseUrl: 'http://dashscope.aliyuncs.com/compatible-mode/v1',
    };
    expect(rejectedGate(autoFor(insecure, 'sk-insecure')).silent).toBe(true);
  });

  it('stays silently off when disabled explicitly', () => {
    expect(rejectedGate(explicitWith({ enabled: false })).silent).toBe(true);
  });

  // 【補足】利用者が明示的に有効化した（enabled: true）のに導出できない場合は、静かにせず案内を出すこと。
  it('still reports the no-model notice when explicitly enabled', () => {
    const gate = rejectedGate(
      explicitWith({ enabled: true }, OPENROUTER, 'sk-or'),
    );
    expect(gate.silent).toBeFalsy();
    expect(gate.notice).toContain('no search model');
  });

  // 【補足】enabled: true だけでモデル未指定でも、導出できるなら既定の検索モデルで通すこと。
  it('derives the backend when explicitly enabled without a model', () => {
    const backend = passedBackend(explicitWith({ enabled: true }));
    expect(backend.modelId).toBe('qwen3.8-flash');
  });

  /** A Config missing most accessors, so automatic derivation throws. （ほとんどのメソッドが欠けた Config。自動導出の途中で例外が発生する） */
  const brokenConfig = (settings: Settings | undefined) =>
    ({
      getWebSearchSettings: () => settings,
      getModel: () => 'some-model',
      getCurrentAuthType: () => 'openai',
      getCurrentModelRegistryBaseUrl: () => undefined,
      getAllConfiguredModels: () => [],
      getModelsConfig: () => ({}),
    }) as unknown as Config;

  it('stays silently off instead of throwing when the config surface is incomplete', () => {
    // The gate runs while the tool registry is being built, for whatever
    // Config shape the caller has. A missing accessor must cost web search,
    // not every other tool in the registry.
    // ゲートはツールレジストリの構築中に、呼び出し元が持つどんな形の Config に対しても実行される。
    // メソッドが欠けていても失うのは Web 検索だけであるべきで、レジストリの他の全ツールを巻き添えにしてはならない。
    expect(rejectedGate(brokenConfig(undefined)).silent).toBe(true);
  });

  // 【補足】導出中に例外が出ても、利用者が明示的に有効化していれば案内を出すこと。
  it('reports explicit opt-in when automatic derivation throws', () => {
    const gate = rejectedGate(brokenConfig({ enabled: true }));
    expect(gate.silent).toBeFalsy();
    expect(gate.notice).toContain('no search model');
  });

  // 【補足】baseUrl・apiKeyEnv を宣言しているのにモデルだけ無い場合は、自動導出で上書きせず案内を出すこと。
  it('does not override a declared env backend when its model is missing', () => {
    const gate = rejectedGate(
      explicitWith({ baseUrl: DASHSCOPE_BASE_URL, apiKeyEnv: TEST_ENV_KEY }),
    );
    expect(gate.silent).toBeFalsy();
    expect(gate.notice).toContain('no search model');
  });

  // 【補足】検索モデルを明示していればそれを使い、既定の検索モデルに置き換えないこと。
  it('prefers an explicitly configured search model over derivation', () => {
    const backend = passedBackend(
      explicitWith(
        { model: 'qwen3.7-plus' },
        { ...STANDARD, id: 'qwen3.7-plus' },
      ),
    );
    expect(backend.modelId).toBe('qwen3.7-plus');
  });
});

// 【補足】実行前の権限確認（confirmation）。Web 検索は外部へクエリを送るので既定で利用者に確認する。
describe('WebSearchTool confirmation', () => {
  it('asks by default, shows the query, and offers the standard always-allow rule', async () => {
    const tool = new WebSearchTool(makeConfig());
    const invocation = tool.build({ query: 'test query' });
    expect(await invocation.getDefaultPermission()).toBe('ask');
    const details = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    expect(details && details.type).toBe('info');
    if (details && details.type === 'info') {
      expect(details.prompt).toContain('test query');
      expect(details.hideAlwaysAllow).toBeUndefined();
      // Tool-level rule (queries are free text, no narrower scope exists),
      // consistent with the other tools' persistent-allow behavior.
      // ツール単位の許可ルール（クエリは自由文なので、これより狭い範囲の指定は無い）。
      // 他のツールの「常に許可」の挙動とも揃えている。
      expect(details.permissionRules).toEqual(['WebSearch']);
    }
  });
});

// 【補足】入力検証: 2 文字未満や空白だけのクエリは build() の時点で例外にする（無駄な課金を避ける）。
describe('WebSearchTool validation', () => {
  it('rejects a query shorter than 2 characters', () => {
    const tool = new WebSearchTool(makeConfig());
    expect(() => tool.build({ query: 'a' })).toThrow(
      /fewer than 2 characters|at least 2 characters/,
    );
  });

  it('rejects a whitespace-only query', () => {
    const tool = new WebSearchTool(makeConfig());
    expect(() => tool.build({ query: '   ' })).toThrow(/at least 2 characters/);
  });
});

// 【補足】ツール実行（execute）の検証群。OpenAI SDK のモック（mockCreate）にストリームを返させ、
// 結果テキストの構成・SDK へ渡すパラメータ・エラー分類・再試行・部分結果の救出・進捗通知を確かめる。
describe('WebSearchTool execute', () => {
  // 【補足】メインモデルから導出した直書きキー（CLI 引数由来）が、実際に OpenAI クライアントへ渡ること。
  it('uses a literal credential derived from the primary model', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch(
      makeConfig({
        settings: undefined,
        models: [],
        primaryModel: 'env-model',
        generationConfig: {
          model: 'env-model',
          authType: AuthType.USE_OPENAI,
          baseUrl: DASHSCOPE_BASE_URL,
          apiKey: 'sk-cli-literal',
        },
        generationConfigSources: { apiKey: { kind: 'cli' } },
      }),
    );
    const opts = mockCtorOpts.current as { apiKey: string };
    expect(opts.apiKey).toBe('sk-cli-literal');
  });

  // 【補足】正常系の結果テキストの構成を確認する: 見出し・回答本文・開いたページ（Opened evidence pages）・
  // 追加候補（Additional search candidates）・実行したクエリ・引用ポリシー・安全フッター（[Safety: …]）。
  // 画面表示用の returnDisplay は「Did 1 search in X.Xs」の形。
  it('returns a structured result with answer, opened pages, candidates, queries, citation policy, and safety footer', async () => {
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, MESSAGE_ITEM], {
      x_tools: { web_search: { count: 1 }, web_extractor: { count: 1 } },
    });

    const { error, returnDisplay, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('Web search results for query: "test query"');
    expect(content).toContain('The answer is 42.');
    expect(content).toContain('Opened evidence pages');
    expect(content).toContain('https://example.com/a');
    expect(content).toContain('Additional search candidates');
    expect(content).toContain('https://example.com/b');
    expect(content).toContain('Queries executed: test query');
    expect(content).toContain('Citation policy:');
    expect(content).toContain('[Safety:');
    // Opened page must not be repeated in the candidates section.
    // 開いたページの URL を候補セクションに重複して載せてはならない。
    const candidatesSection = content.slice(
      content.indexOf('Additional search candidates'),
    );
    expect(candidatesSection).not.toContain('https://example.com/a');
    expect(returnDisplay).toMatch(/^Did 1 search in \d+(\.\d+)?s$/);
  });

  // 【補足】Responses API へのリクエスト内容: store: false（会話をサーバーに保存しない）、ストリーミング、
  // 「検索結果は信頼できない」旨の instructions、web_search と web_extractor の両ツール。
  it('passes instructions, store:false, and both tools to the backend', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch();
    const params = mockCreate.mock.calls[0][0];
    expect(params.store).toBe(false);
    expect(params.stream).toBe(true);
    expect(params.instructions).toContain('untrusted');
    expect(params.input).toBe('Perform a web search for the query: test query');
    expect(params.tools).toEqual([
      { type: 'web_search' },
      { type: 'web_extractor' },
    ]);
  });

  // 【補足】webExtractor: false ならツールは web_search だけになること。
  it('omits web_extractor when disabled', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch(
      makeConfig({
        settings: { enabled: true, model: 'qwen3.6-plus', webExtractor: false },
      }),
    );
    expect(mockCreate.mock.calls[0][0].tools).toEqual([{ type: 'web_search' }]);
  });

  // 【補足】モデル登録のカスタムヘッダーと User-Agent が OpenAI クライアントの既定ヘッダーに入ること。
  it('merges the resolved entry customHeaders into the search client headers', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch(
      makeConfig({
        models: [
          dsModel({
            generationConfig: { customHeaders: { 'X-Gateway-Route': 'ds' } },
          }),
        ],
      }),
    );
    const opts = mockCtorOpts.current as {
      defaultHeaders: Record<string, string>;
    };
    expect(opts.defaultHeaders['X-Gateway-Route']).toBe('ds');
    expect(opts.defaultHeaders['User-Agent']).toContain('QwenCode/');
    expect(opts.defaultHeaders).not.toHaveProperty('X-DashScope-Source-Config');
  });

  // 【補足】QwenCloud ホストへの検索では、利用経路（CLI / desktop）を示す X-DashScope-Source-Config ヘッダーを
  // 付けること。利用者が設定した小文字の同名ヘッダーは除去して上書きされる。
  // `{ ...makeConfig(), getChannel }` はスプレッドで偽 Config にメソッドを 1 つ足している。
  it.each([
    [undefined, 'qwen-code-cli'],
    ['CLI', 'qwen-code-cli'],
    ['desktop', 'qwen-code-desktop'],
  ])('attributes searches from channel %s', async (channel, t1) => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    await runSearch({
      ...makeConfig({
        models: [
          dsModel({
            baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
            generationConfig: {
              customHeaders: { 'x-dashscope-source-config': 'user' },
            },
          }),
        ],
      }),
      getChannel: () => channel,
    } as Config);
    const opts = mockCtorOpts.current as {
      defaultHeaders: Record<string, string>;
    };
    expect(opts.defaultHeaders['X-DashScope-Source-Config']).toBe(
      JSON.stringify({
        channel: 'qianwenai-inner-agents',
        source: 'model',
        tags: { t1, t2: 'payg' },
      }),
    );
    expect(opts.defaultHeaders).not.toHaveProperty('x-dashscope-source-config');
  });

  // 【補足】ヘッダー値の `${session_id}` のような動的展開が許可されているとき、検索クライアントの fetch が
  // 送信時にセッション ID を取得して展開すること（data: URL に送って実ネットワークを使わずに確かめる）。
  it('installs dynamic header expansion on the search client fetch', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    const config = makeConfig({
      allowDynamicHeaderValues: true,
      models: [
        dsModel({
          generationConfig: { customHeaders: { 'X-Session': '${session_id}' } },
        }),
      ],
    });
    const getSessionId = vi.spyOn(config, 'getSessionId');
    await runSearch(config);
    const opts = mockCtorOpts.current as {
      defaultHeaders: Record<string, string>;
      fetch: typeof globalThis.fetch;
    };

    await opts.fetch('data:text/plain,ok', { headers: opts.defaultHeaders });

    expect(getSessionId).toHaveBeenCalledOnce();
  });

  // 【補足】巨大な回答（15 万文字）は切り詰めるが、出典 URL・クエリ・安全フッターは残すこと。
  // ツール結果がコンテキストウィンドウを圧迫しないための上限（約 10 万文字）。
  it('truncates an oversized answer while preserving source URLs and the safety footer', async () => {
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, messageItem('x'.repeat(150_000))]);
    const { content } = await runSearch();
    expect(content).toContain('answer truncated to fit');
    // The citation evidence must survive — only the answer text shrinks.
    // 引用の根拠（URL）は残らなければならない。縮めるのは回答本文だけ。
    expect(content).toContain('Opened evidence pages');
    expect(content).toContain('https://example.com/a');
    expect(content).toContain('https://example.com/b');
    expect(content).toContain('Queries executed: test query');
    expect(content).toContain('[Safety:');
    expect(content.length).toBeLessThan(102_000);
  });

  it('does not split a surrogate pair at the truncation boundary', async () => {
    // 60k emoji = 120k UTF-16 code units of non-BMP text; both the answer
    // shrink and the backstop slice must land on a character boundary or the
    // result embeds a lone surrogate that breaks the next request's
    // serialization.
    // 絵文字 6 万個は BMP 外の文字なので UTF-16 で 12 万コードユニットになる。回答の縮小処理も最終安全網の切り詰めも
    // 文字の境界で切らなければならない。さもないと結果に片割れのサロゲート（lone surrogate）が混入し、
    // 次のリクエストの JSON シリアライズを壊す。
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, messageItem('😀'.repeat(60_000))]);
    const { content } = await runSearch();
    expect(content).toContain('answer truncated to fit');
    // No high surrogate without its low surrogate anywhere in the payload.
    // ペイロードのどこにも「下位サロゲートを伴わない上位サロゲート」が無いこと。
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(content)).toBe(false);
  });

  // 【補足】モデルが回答文を書く前にストリームが切れても、抽出済みページの内容を回答の代わりに使い、
  // 「部分結果」とラベルを付けて返すこと（検索に払った費用を無駄にしないための救出 salvage）。
  it('salvages extracted page content as the answer when the stream dies before narration', async () => {
    mockCreate.mockResolvedValueOnce(
      dyingStream(CREATED, done(SEARCH_ITEM), done(EXTRACTOR_ITEM)),
    );
    const { error, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('[Partial result:');
    // EXTRACTOR_ITEM's output/goal back-fill the missing narration.
    // EXTRACTOR_ITEM の output と goal が、欠けた回答文を補う。
    expect(content).toContain('page content');
    expect(content).toContain('verify facts');
  });

  // 【補足】候補 URL は 25 件まで、開いたページは 25 件までに制限し、省略した件数を明記すること。
  it('caps candidate URLs and notes the omission', async () => {
    const manySources = Array.from({ length: 40 }, (_, i) => ({
      type: 'url',
      url: `https://example.com/${i}`,
    }));
    respond([
      {
        ...SEARCH_ITEM,
        action: { ...SEARCH_ITEM.action, sources: manySources },
      },
      MESSAGE_ITEM,
    ]);
    const { content } = await runSearch();
    expect(content).toContain('15 more candidate URL(s) omitted');
  });

  it('caps opened URLs and notes the omission', async () => {
    const manyOpened = Array.from(
      { length: 30 },
      (_, i) => `https://example.com/opened/${i}`,
    );
    respond([
      SEARCH_ITEM,
      {
        type: 'web_extractor_call',
        status: 'completed',
        urls: manyOpened,
        output: 'content',
      },
      MESSAGE_ITEM,
    ]);
    const { content } = await runSearch();
    expect(content).toContain('Opened evidence pages');
    expect(content).toContain('https://example.com/opened/24');
    expect(content).not.toContain('https://example.com/opened/25');
    expect(content).toContain('5 more opened page(s) omitted');
  });

  // 【補足】ここからエラー分類。HTTP 429 → レート制限、400 → バックエンド失敗（サーバーのメッセージ付き）、
  // ストリーム開始前の通信失敗 → バックエンド失敗。エラー種別は LLM や UI が対処を変えるために使う。
  it('maps HTTP 429 to WEB_SEARCH_RATE_LIMITED', async () => {
    mockCreate.mockRejectedValueOnce(
      Object.assign(new Error('Too many requests'), { status: 429 }),
    );
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_RATE_LIMITED);
  });

  it('maps HTTP 400 (unsupported model) to WEB_SEARCH_BACKEND_FAILED with the server message', async () => {
    mockCreate.mockRejectedValueOnce(
      Object.assign(new Error("Unsupported model: 'qwen2.5-7b-instruct'."), {
        status: 400,
      }),
    );
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.error?.message).toContain('Unsupported model');
  });

  it('maps a pre-stream transport failure to WEB_SEARCH_BACKEND_FAILED', async () => {
    mockCreate.mockRejectedValueOnce(new Error('ENOTFOUND'));
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
  });

  /** Every attempt answers `items`; runs through the retry backoff. （毎回の試行に `items` を返させ、偽タイマーで再試行の待ち時間を飛ばして実行する） */
  async function runRetrying(items: StreamEvent[], status?: string) {
    vi.useFakeTimers();
    mockCreate.mockResolvedValue(
      makeStream(completedEvents(items, undefined, status)),
    );
    return runSearchWithRetryTimers(makeConfig());
  }

  // 【補足】モデルが検索せずに答えた場合は 1 回だけ再試行し、それでも検索しなければ NO_SEARCH_PERFORMED にすること。
  // 検索していない回答は根拠が無いので、そのまま LLM に渡さない。
  it('retries once when no search was performed, then errors with NO_SEARCH_PERFORMED', async () => {
    const result = await runRetrying([MESSAGE_ITEM]);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(result.error?.type).toBe(
      ToolErrorType.WEB_SEARCH_NO_SEARCH_PERFORMED,
    );
  });

  // 【補足】1 回目は検索なし、2 回目で検索した場合は成功として扱うこと。
  it('succeeds on the retry after an initial no-search response', async () => {
    vi.useFakeTimers();
    respond([MESSAGE_ITEM]);
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    const result = await runSearchWithRetryTimers(makeConfig());
    expect(result.error).toBeUndefined();
    expect(result.llmContent as string).toContain('The answer is 42.');
  });

  // 【補足】失敗した検索呼び出しは「検索した」と数えないこと。
  it('does not count a failed search call — retries then reports NO_SEARCH_PERFORMED', async () => {
    const result = await runRetrying([
      failedSearch('test query'),
      MESSAGE_ITEM,
    ]);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(result.error?.type).toBe(
      ToolErrorType.WEB_SEARCH_NO_SEARCH_PERFORMED,
    );
  });

  // 【補足】失敗した検索と成功した検索が混在するときは、失敗分のクエリ・URL を結果に含めないこと。
  it('ignores a failed search call alongside a completed one', async () => {
    respond([failedSearch('bad query'), SEARCH_ITEM, MESSAGE_ITEM]);
    const { error, returnDisplay, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).not.toContain('https://example.com/failed');
    expect(content).not.toContain('bad query');
    expect(returnDisplay).toMatch(/^Did 1 search in/);
  });

  // 【補足】ページ抽出に失敗した URL は「開いたページ」ではなく候補の扱いに留めること（根拠の格付けを正しく保つ）。
  it('keeps a failed extractor attempt in the candidate tier, not opened evidence', async () => {
    const failedExtractor = {
      type: 'web_extractor_call',
      status: 'failed',
      urls: ['https://example.com/a'],
    };
    respond([SEARCH_ITEM, failedExtractor, MESSAGE_ITEM]);
    const { error, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).not.toContain('Opened evidence pages');
    const candidatesSection = content.slice(
      content.indexOf('Additional search candidates'),
    );
    expect(candidatesSection).toContain('https://example.com/a');
  });

  // 【補足】検索したが出典が 0 件なら NO_RESULTS。その場合も安全フッターは付けること。
  it('returns NO_RESULTS with the safety footer when the search yields nothing', async () => {
    respond([
      {
        type: 'web_search_call',
        status: 'completed',
        action: { type: 'search', queries: ['test query'], sources: [] },
      },
    ]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_NO_RESULTS);
    expect(result.llmContent as string).toContain('[Safety:');
  });

  it('surfaces a typeless in-stream error event (HTTP 200 + event:error) with the server message', async () => {
    // DashScope shape captured by live probe: no `type`, no `error` wrapper.
    // 実際の通信で確認した DashScope のエラー形式: `type` も `error` のラッパーも無い。
    // 【補足】HTTP 200 のストリーム中に error イベントが来る形式でも、サーバーのメッセージを利用者に見せること。
    respondRaw([
      {
        code: 'InvalidParameter',
        message: "Unsupported model: 'qwen2.5-7b-instruct'.",
        request_id: 'req-1',
      },
    ]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.error?.message).toContain('InvalidParameter');
    expect(result.error?.message).toContain('Unsupported model');
  });

  // 【補足】ストリーム中のレート制限エラーと、response.failed / response.cancelled 終了イベントを作る部品。
  const THROTTLED = {
    code: 'Throttling.RateQuota',
    message: 'Requests throttled.',
  };
  const failedEvent = (type: 'failed' | 'cancelled') => ({
    type: `response.${type}`,
    response: { status: type, output: [] },
  });

  it('maps an in-stream Throttling error to WEB_SEARCH_RATE_LIMITED', async () => {
    respondRaw([THROTTLED]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_RATE_LIMITED);
  });

  /** A search executed (and billed) before `terminal`: its sources must surface as a partial result. （`terminal` イベントより前に検索が実行され課金済みなら、その出典を部分結果として返さなければならない） */
  async function expectSalvaged(terminal: StreamEvent) {
    respondRaw([CREATED, done(SEARCH_ITEM), terminal]);
    const { error, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('Partial result');
    expect(content).toContain('https://example.com/a');
  }

  // Each salvage path matches the transport-error path.
  // どの救出経路も、通信エラー時の救出経路と同じ振る舞いになる。
  it('salvages streamed results when an in-stream error follows an executed search', () =>
    expectSalvaged(THROTTLED));

  it('salvages streamed results when the backend reports the request as failed', () =>
    expectSalvaged(failedEvent('failed')));

  // 【補足】検索が実行されていない状態での failed / cancelled 終了は、救出せずバックエンド失敗にすること。
  it('handles a response.failed terminal event', async () => {
    respondRaw([CREATED, failedEvent('failed')]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
  });

  it('maps a terminal failed status to WEB_SEARCH_BACKEND_FAILED', async () => {
    respond([], undefined, 'failed');
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
  });

  it('handles a response.cancelled terminal event with no prior search', async () => {
    respondRaw([CREATED, failedEvent('cancelled')]);
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
  });

  it('salvages streamed results when the backend cancels after an executed search', () =>
    expectSalvaged(failedEvent('cancelled')));

  // 【補足】status: incomplete（トークン上限等で途中終了）の応答は、成功扱いだが「部分結果」とラベルを付けること。
  it('labels an incomplete response as partial', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM], undefined, 'incomplete');
    const result = await runSearch();
    expect(result.error).toBeUndefined();
    expect(result.llmContent as string).toContain('[Partial result:');
    expect(result.returnDisplay).toContain('(partial result)');
  });

  // 【補足】完了イベントに output が無い場合は、ストリーム中に受け取った項目から結果を組み立てること。
  it('falls back to streamed items when the terminal event omits output', async () => {
    respondRaw([
      CREATED,
      done(SEARCH_ITEM),
      done(MESSAGE_ITEM),
      { type: 'response.completed', response: { status: 'completed' } },
    ]);
    const { error, returnDisplay, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('The answer is 42.');
    expect(content).toContain('https://example.com/a');
    expect(returnDisplay).toMatch(/^Did 1 search in/);
  });

  // 【補足】incomplete でも検索していなければ部分成功にせず、再試行のうえ NO_SEARCH_PERFORMED にすること。
  it('does not report an incomplete response as partial success when no search ran', async () => {
    const result = await runRetrying([MESSAGE_ITEM], 'incomplete');
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(result.error?.type).toBe(
      ToolErrorType.WEB_SEARCH_NO_SEARCH_PERFORMED,
    );
  });

  // 【補足】回答文の差分（ストリーミングで少しずつ届くテキスト）イベントを作る部品。
  const delta = (text: string) => ({
    type: 'response.output_text.delta',
    delta: text,
  });

  // 【補足】検索後にストリームが途中で切れたら、そこまでの回答文を部分結果として返すこと。
  it('returns a labeled partial result when the stream dies mid-flight', async () => {
    mockCreate.mockResolvedValueOnce(
      dyingStream(CREATED, done(SEARCH_ITEM), delta('partial answer')),
    );
    const { error, content } = await runSearch();
    expect(error).toBeUndefined();
    expect(content).toContain('[Partial result:');
    expect(content).toContain('partial answer');
  });

  // 【補足】検索が 1 度も実行されていない途中の文章は、根拠の無い（検証されていない）テキストなので救出しないこと。
  it('does not salvage a mid-stream partial that contains no executed search', async () => {
    mockCreate.mockResolvedValueOnce(
      dyingStream(CREATED, delta('unaudited text')),
    );
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.llmContent as string).not.toContain('unaudited text');
  });

  /** Runs one search over raw `events`, collecting its string progress updates. （生のイベント列で検索を 1 回実行し、文字列の進捗通知を集めて返す） */
  async function progressUpdates(events: StreamEvent[]) {
    respondRaw(events);
    const invocation = new WebSearchTool(makeConfig()).build({
      query: 'test query',
    });
    const updates: string[] = [];
    await invocation.execute(new AbortController().signal, (output) => {
      if (typeof output === 'string') updates.push(output);
    });
    return updates;
  }

  const COMPLETED = {
    type: 'response.completed',
    response: { status: 'completed', output: [SEARCH_ITEM, MESSAGE_ITEM] },
  };

  // 【補足】実行中に「Searching: <クエリ>」「Found N sources」の進捗通知が UI へ送られること。
  it('streams progress updates', async () => {
    const updates = await progressUpdates([
      CREATED,
      {
        type: 'response.output_item.added',
        item: { type: 'web_search_call', action: { queries: ['test query'] } },
      },
      done(SEARCH_ITEM),
      done(MESSAGE_ITEM),
      COMPLETED,
    ]);
    expect(updates).toContain('Searching: test query');
    expect(updates).toContain('Found 2 sources');
  });

  it('does not report sources for a failed web_search_call', async () => {
    const updates = await progressUpdates([
      CREATED,
      done({
        type: 'web_search_call',
        status: 'failed',
        action: {
          queries: ['test query'],
          sources: [{ type: 'url', url: 'https://example.com/x' }],
        },
      }),
      done(SEARCH_ITEM),
      done(MESSAGE_ITEM),
      COMPLETED,
    ]);
    // The failed item's sources must not produce a progress update; only
    // the completed SEARCH_ITEM (2 sources) should.
    // 失敗した項目の出典で進捗通知を出してはならない。通知するのは完了した SEARCH_ITEM（出典 2 件）だけ。
    expect(updates.filter((u) => u.startsWith('Found'))).toEqual([
      'Found 2 sources',
    ]);
  });

  // 【補足】ツール登録後に API キーが消えた場合、実行時にゲートを再評価して安全側（何も送らない）で失敗すること。
  it('fails closed when the gate breaks at execute time', async () => {
    delete process.env[TEST_ENV_KEY];
    const result = await runSearch();
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  // 【補足】ツール説明に現在の年月を埋め込むこと（モデルが古い年で検索しないため）。偽タイマーで日時を固定する。
  it('embeds the current month and year in the schema description', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 21));
    const tool = new WebSearchTool(makeConfig());
    const schema = tool.schema;
    expect(schema.description).toContain('July 2026');
    vi.useRealTimers();
  });
});

// 【補足】引用方法の指示: モデルには出典を「タイトル無しの素の URL（bare URL）を 1 行ずつ」書かせる。
// Markdown リンクにするとタイトルが捏造されやすく、検証もできないため。
describe('WebSearchTool citations', () => {
  it('asks the model to cite bare URLs without titles', async () => {
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, MESSAGE_ITEM]);
    const content = (await runSearch()).content;
    expect(content).toContain('as bare URLs, one per line');
    expect(content).toContain('cannot be verified');
    expect(content).not.toContain('as markdown links');
  });

  it('shows a bare URL citation example in the tool description', () => {
    const description = new WebSearchTool(makeConfig()).schema.description;
    expect(description).toContain(
      '- https://www.cms.gov/files/document/r12951cp.pdf',
    );
    expect(description).toContain('do not wrap them in markdown links');
    expect(description).not.toContain('](https://');
  });
});

// 【補足】1 回の検索の実行時間予算（timeoutMs）のテスト群。設定値の検証・正規化、予算切れでのタイムアウト、
// 予算切れ時の部分結果の救出、呼び出し元による中断（キャンセル）との区別を確かめる。
describe('WebSearchTool budget', () => {
  const withBudget = (timeoutMs: number) =>
    makeConfig({
      settings: { enabled: true, model: 'qwen3.6-plus', timeoutMs },
    });

  /** Streams `items`, then hangs (like a slow search) until aborted; `onHang` runs once listening. （`items` を流した後、遅い検索のように中断されるまで止まり続けるストリームを返させる。中断の待ち受けを始めた時点で `onHang` を 1 回呼ぶ） */
  const hangAfter = (items: StreamEvent[], onHang?: () => void) =>
    mockCreate.mockImplementation(
      (_params: unknown, { signal }: { signal: AbortSignal }) =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            yield CREATED;
            for (const item of items) yield done(item);
            await new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
              onHang?.();
            });
          },
        }),
    );

  it('uses a configured budget and falls back to the default for unusable values', () => {
    expect(resolveWebSearchTimeoutMs(undefined)).toBe(120_000);
    expect(resolveWebSearchTimeoutMs(30_000)).toBe(30_000);
    expect(resolveWebSearchTimeoutMs(600_000)).toBe(600_000);
    // Rejected rather than clamped: a typo must not become a long wait.
    // 範囲内に丸める（clamp）のではなく既定値に戻す: 打ち間違いが長い待ち時間になってはならない。
    for (const unusable of [0, -1, 1.5, Number.NaN, 600_001, 1.5e9]) {
      expect(resolveWebSearchTimeoutMs(unusable)).toBe(
        DEFAULT_WEB_SEARCH_TIMEOUT_MS,
      );
    }
  });

  // 【補足】明示設定の経路と環境変数宣言の経路の両方でゲートを評価し、結果を配列で返すヘルパー。
  const explicitAndEnvDeclared = (explicitMs: number, envMs: number) => [
    evaluateWebSearchGate(withBudget(explicitMs)),
    evaluateWebSearchGate(
      makeConfig({ settings: envSettings({ timeoutMs: envMs }), models: [] }),
    ),
  ];

  it('carries a configured budget on the explicit and env-declared paths', () => {
    const [explicit, envDeclared] = explicitAndEnvDeclared(90_000, 45_000);
    expect(explicit.ok && explicit.backend.timeoutMs).toBe(90_000);
    expect(envDeclared.ok && envDeclared.backend.timeoutMs).toBe(45_000);
  });

  it('normalizes an out-of-range budget on the explicit and env-declared paths', () => {
    // settings.json is not re-validated at load, so the gate read sites are
    // the only guard keeping a hand-edited value from reaching the backend.
    // settings.json は読み込み時に再検証されないので、ゲートで値を読む箇所が、手で書き換えた値が
    // バックエンドに届くのを防ぐ唯一の防御になる。
    const [explicit, envDeclared] = explicitAndEnvDeclared(0, 0);
    expect(explicit.ok && explicit.backend.timeoutMs).toBe(
      DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    );
    expect(envDeclared.ok && envDeclared.backend.timeoutMs).toBe(
      DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    );
  });

  // 【補足】固定値ではなく設定した予算（200ms）でタイムアウトし、メッセージにも秒数が出ること。
  it('times out on the configured budget rather than a fixed one', async () => {
    hangAfter([]);
    const result = await runSearch(withBudget(200));
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.error?.message).toBe('Web search timed out after 0.2s.');
    // The SDK's own request timeout follows the same budget.
    // SDK 自体のリクエストタイムアウトも同じ予算に従う。
    expect((mockCtorOpts.current as { timeout: number }).timeout).toBe(200);
  });

  // 【補足】1 秒未満の予算でも「0s」に丸めず、ミリ秒単位で表示すること。
  it('reports a sub-second budget to the millisecond instead of rounding it to zero', async () => {
    hangAfter([]);
    const result = await runSearch(withBudget(40));
    expect(result.error?.message).toBe('Web search timed out after 0.04s.');
  });

  it('salvages the partial result when the budget expires after a search ran', async () => {
    // terminalFailure tries partial salvage before the timeout arm: a search
    // that spent its budget after collecting evidence must return it.
    // terminalFailure（終了時の失敗処理）は、タイムアウトの分岐より先に部分結果の救出を試みる:
    // 根拠を集めた後に予算を使い切った検索は、その根拠を返さなければならない。
    hangAfter([SEARCH_ITEM, { ...EXTRACTOR_ITEM, output: 'x'.repeat(20_000) }]);
    const { error, content } = await runSearch(withBudget(200));
    expect(error).toBeUndefined();
    expect(content).toContain('[Partial result:');
    expect(content).toContain('[Raw page content salvaged');
    expect(content).toContain('Truncated to 6000 characters.');
  });

  it('reports cancellation instead of salvaging when the caller aborts', async () => {
    // terminalFailure checks the caller's signal before the salvage arm: an
    // aborted search must not hand the model salvaged partial evidence.
    // terminalFailure は救出の分岐より先に呼び出し元の中断シグナルを確認する: 中断された検索は、
    // 救出した部分的な根拠をモデルに渡してはならない（利用者が止めた操作の結果を使わせないため）。
    const controller = new AbortController();
    hangAfter([SEARCH_ITEM], () => controller.abort());
    const tool = new WebSearchTool(makeConfig());
    const result = await tool
      .build({ query: 'test query' })
      .execute(controller.signal);
    expect(result.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(result.error?.message).toBe('Web search cancelled.');
    expect(result.llmContent).not.toContain('[Partial result:');
  });
});

// 【補足】モデルの回答文が届かずストリームが切れたとき、抽出済みページ本文を代わりに返す
// フォールバック（extractor fallback）のテスト群。生のページ本文であることをラベルで明示し、6000 文字で切り詰める。
describe('WebSearchTool extractor fallback', () => {
  // 【補足】検索 → ページ抽出（本文 pageText）まで進んだ後、回答文の前にストリームが切れる状況を作る。
  const streamDyingAfterPageRead = (pageText: string) =>
    dyingStream(
      CREATED,
      done(SEARCH_ITEM),
      done({ ...EXTRACTOR_ITEM, output: pageText }),
    );

  // 【補足】救出した本文には「生のページ内容である」ラベルを付け、短ければ切り詰め表示は付けないこと。
  it('labels salvaged page text as raw page content', async () => {
    mockCreate.mockResolvedValueOnce(streamDyingAfterPageRead('page content'));
    const content = (await runSearch()).content;
    expect(content).toContain(
      "[Raw page content salvaged from the search agent's page reads — its narrated answer did not arrive.]",
    );
    expect(content).toContain('page content');
    expect(content).not.toContain('Truncated to');
  });

  it('does not split a surrogate pair when salvaged page text is truncated', async () => {
    // The fixture length leans on the 41-unit '[Extracted content — goal:
    // verify facts]\n' prefix collectFromItems prepends: 41 + 5958 'a's
    // places the emoji's high surrogate exactly at the 6000-unit cut.
    // テストデータの長さは、collectFromItems が先頭に付ける 41 コードユニットの接頭辞
    // '[Extracted content — goal: verify facts]\n' を前提にしている: 41 + 'a' 5958 個で、絵文字の上位サロゲートが
    // ちょうど 6000 ユニット目の切れ目に来る。
    mockCreate.mockResolvedValueOnce(
      streamDyingAfterPageRead('a'.repeat(5_958) + '\u{1F600}'),
    );
    const content = (await runSearch()).content;
    // The cut backs off one unit to keep the pair whole, and the label
    // reports the 5999 units actually delivered, not the 6000 bound.
    // 切れ目を 1 ユニット手前に戻してサロゲートペアを壊さず、ラベルには上限の 6000 ではなく
    // 実際に渡した 5999 ユニットを表示する。
    expect(content).toContain('Truncated to 5999 characters.]');
    // No high surrogate without its low surrogate anywhere in the payload.
    // ペイロードのどこにも「下位サロゲートを伴わない上位サロゲート」が無いこと。
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(content)).toBe(false);
  });

  // 【補足】救出した本文は 6000 文字までに制限すること。
  it('bounds salvaged page text when the narration never arrived', async () => {
    mockCreate.mockResolvedValueOnce(
      streamDyingAfterPageRead('x'.repeat(20_000)),
    );
    const content = (await runSearch()).content;
    expect(content).toContain('Truncated to 6000 characters.]');
    expect(content).toContain('x'.repeat(5_000));
    expect(content).not.toContain('x'.repeat(6_000));
  });

  // 【補足】回答文が届いている場合は、ページ本文を結果に混ぜないこと（未加工の外部テキストを不要に渡さない）。
  it('never uses page text when the narration arrived', async () => {
    respond([
      SEARCH_ITEM,
      { ...EXTRACTOR_ITEM, output: 'unrelated page body' },
      MESSAGE_ITEM,
    ]);
    const content = (await runSearch()).content;
    expect(content).toContain('The answer is 42.');
    expect(content).not.toContain('unrelated page body');
    expect(content).not.toContain('[Raw page content');
  });
});

// 【補足】引用に関する不変条件（invariants）。説明文・結果フッター・URL リストの間で指示が食い違わないことを確かめる。
describe('WebSearchTool citation invariants', () => {
  it('renders every evidence bullet as a bare URL and nothing else', async () => {
    // The citation policy tells the model the page lists give URLs only; a
    // bullet carrying anything else would contradict it silently.
    // 引用ポリシーはモデルに「ページ一覧には URL だけが載る」と伝えている。URL 以外を含む箇条書きがあれば、
    // そのポリシーと気付かれないまま矛盾してしまう。
    respond([SEARCH_ITEM, EXTRACTOR_ITEM, MESSAGE_ITEM]);
    const content = (await runSearch()).content;
    const evidence = content.slice(
      content.indexOf('Opened evidence pages'),
      content.indexOf('Queries executed'),
    );
    const bullets = evidence
      .split('\n')
      .filter((line) => line.startsWith('- '));
    expect(bullets.length).toBeGreaterThanOrEqual(2);
    for (const bullet of bullets) {
      expect(bullet).toMatch(/^- https?:\/\/\S+$/);
    }
  });

  // 【補足】ツール説明の CRITICAL REQUIREMENT 節と結果フッターの Citation policy が、どちらも CITATION_RULES
  // という同じ定義から作られていること（片方だけ書き換えて食い違うのを防ぐ）。
  it('states the citation rules once for the description and the result footer', async () => {
    respond([SEARCH_ITEM, MESSAGE_ITEM]);
    const content = (await runSearch()).content;
    const description =
      new WebSearchTool(makeConfig()).schema.description ?? '';
    const critical = description.slice(
      description.indexOf('CRITICAL REQUIREMENT'),
      description.indexOf('  - Example format:'),
    );
    expect(
      critical.split('\n').filter((line) => line.startsWith('  - ')),
    ).toEqual(CITATION_RULES.map((rule) => `  - ${rule}`));
    // Exactly the rules, then the safety footer: an exception added to the
    // footer alone would leave two contradictory policies in one context.
    // ルールそのものの直後に安全フッターが続くこと: フッターにだけ例外を足すと、1 つのコンテキストに
    // 矛盾する 2 つのポリシーが残ってしまう。
    expect(content).toContain(
      `\n\nCitation policy: ${CITATION_RULES.map((rule) => `${rule}.`).join(' ')}\n\n[Safety:`,
    );
  });
});

// 【補足】セッションあたりの検索回数上限（maxPerSession）のテスト群。モデルが検索を繰り返して費用が膨らむのを防ぐ。
// 上限を超えた呼び出しはエラーではなく「実行しなかった」旨の通常結果を返し、外部へは何も送らない。
// カウンターは Config.getWebSearchSessionUsage() の共有オブジェクト（テストでは sessionUsage）。
describe('WebSearchTool session budget', () => {
  // 【補足】正常な検索応答のストリームと、上限 maxPerSession を設定した Config を作るヘルパー。
  const answeredStream = () =>
    makeStream(completedEvents([SEARCH_ITEM, MESSAGE_ITEM]));
  const cappedConfig = (
    maxPerSession: number,
    sessionUsage?: { calls: number },
  ) =>
    makeConfig({
      settings: { enabled: true, model: 'qwen3.6-plus', maxPerSession },
      sessionUsage,
    });

  // 【補足】上限値の検証: 正の整数かつ上限以内ならその値、それ以外（0・負数・小数・NaN・上限超え）は既定値。
  it('resolves the configured cap and falls back to the default otherwise', () => {
    expect(resolveWebSearchMaxPerSession(undefined)).toBe(
      DEFAULT_WEB_SEARCH_MAX_PER_SESSION,
    );
    expect(resolveWebSearchMaxPerSession(5)).toBe(5);
    for (const value of [0, -1, 1.5, Number.NaN, 10_001]) {
      expect(resolveWebSearchMaxPerSession(value)).toBe(
        DEFAULT_WEB_SEARCH_MAX_PER_SESSION,
      );
    }
  });

  // 【補足】上限 2 で 3 回呼ぶと、3 回目は API を呼ばずスキップし、設定キー名・環境変数名を含む説明を返すこと。
  it('skips a call past the cap with a non-error result and sends nothing', async () => {
    mockCreate.mockImplementation(() => Promise.resolve(answeredStream()));
    const config = cappedConfig(2);

    const first = await runSearch(config);
    const second = await runSearch(config);
    const third = await runSearch(config);

    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect(third.error).toBeUndefined();
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(third.returnDisplay).toBe(
      'Skipped: session web search budget used (2/2)',
    );
    const content = third.llmContent as string;
    expect(content.startsWith('Web search was not performed:')).toBe(true);
    expect(content).toContain('(2 of 2 web_search calls)');
    expect(content).toContain('tools.webSearch.maxPerSession');
    expect(content).toContain('WEB_SEARCH_MAX_PER_SESSION');
    // Nothing external reached the model, so no untrusted-content footer.
    // 外部由来の内容はモデルに届いていないので、信頼できない内容向けのフッターは付けない。
    expect(content).not.toContain('[Safety:');
  });

  // 【補足】失敗した検索も、リクエストを送った（費用が発生し得る）ので回数に数えること。
  it('counts a search that fails, because the request was sent', async () => {
    mockCreate
      .mockRejectedValueOnce(
        Object.assign(new Error('Internal error'), { status: 500 }),
      )
      .mockImplementation(() => Promise.resolve(answeredStream()));
    const config = cappedConfig(2);

    const failed = await runSearch(config);
    const succeeded = await runSearch(config);
    const skipped = await runSearch(config);

    expect(failed.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(succeeded.error).toBeUndefined();
    expect(skipped.returnDisplay).toBe(
      'Skipped: session web search budget used (2/2)',
    );
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  // 【補足】ゲートで拒否されリクエストを送らなかった呼び出しは数えないこと。
  it('does not count a call the gate turns away before any request', async () => {
    const usage = { calls: 0 };
    delete process.env[TEST_ENV_KEY];

    const blocked = await runSearch(cappedConfig(1, usage));

    expect(blocked.error?.type).toBe(ToolErrorType.WEB_SEARCH_BACKEND_FAILED);
    expect(usage.calls).toBe(0);

    process.env[TEST_ENV_KEY] = 'sk-test';
    mockCreate.mockImplementation(() => Promise.resolve(answeredStream()));
    const allowed = await runSearch(cappedConfig(1, usage));

    expect(allowed.error).toBeUndefined();
    expect(usage.calls).toBe(1);
  });

  it('lets calls batched in one turn through only up to the cap', async () => {
    // The check and the increment sit after the last await before the
    // request; a check before an await would let all three pass.
    // 上限チェックとカウント加算は、リクエスト前の最後の await より後にある。await より前でチェックすると、
    // 同時に走った 3 つの呼び出しがすべて「まだ 0 回」と判定して通ってしまう。
    // 【補足】JavaScript はシングルスレッドだが、await のたびに他の処理に順番が回る。そのためチェックと加算を
    // await を挟まずに続けて行うことで、Java の synchronized のような排他を実現している。
    mockCreate.mockImplementation(() => Promise.resolve(answeredStream()));
    const config = cappedConfig(2);

    const results = await Promise.all([
      runSearch(config),
      runSearch(config),
      runSearch(config),
    ]);

    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(
      results.filter((result) =>
        String(result.returnDisplay).startsWith('Skipped:'),
      ),
    ).toHaveLength(1);
  });
});

// 【補足】許可ホスト（allowedHosts / WEB_SEARCH_ALLOWED_HOSTS）のテスト群。DashScope 以外の社内ゲートウェイ等を、
// 明示設定したバックエンドに限って許可するための設定。自動導出の範囲は決して広げない。
describe('evaluateWebSearchGate allowedHosts', () => {
  const GATEWAY = 'https://llm-gw.example.com/dashscope/v1';

  // 【補足】一覧にあるホスト、またはそのサブドメイン（接尾辞一致）を受け入れること。modelProviders 経由の宣言でも同様。
  it('accepts a listed host on the env-declared backend', () => {
    const backend = passedBackend(
      makeConfig({
        settings: envSettings({
          baseUrl: GATEWAY,
          allowedHosts: ['llm-gw.example.com'],
        }),
      }),
    );
    expect(backend.baseUrl).toBe(GATEWAY);
  });

  it('accepts a subdomain of a listed suffix', () => {
    const backend = passedBackend(
      makeConfig({
        settings: envSettings({
          baseUrl: GATEWAY,
          allowedHosts: ['example.com'],
        }),
      }),
    );
    expect(backend.baseUrl).toBe(GATEWAY);
  });

  it('accepts a listed host declared through modelProviders', () => {
    const backend = passedBackend(
      makeConfig({
        settings: {
          enabled: true,
          model: 'qwen3.6-plus',
          allowedHosts: ['llm-gw.example.com'],
        },
        models: [
          {
            id: 'qwen3.6-plus',
            authType: 'openai',
            envKey: TEST_ENV_KEY,
            baseUrl: GATEWAY,
          },
        ],
      }),
    );
    expect(backend.baseUrl).toBe(GATEWAY);
  });

  // 【補足】一覧に無いカスタムホストを拒否するとき、解決策として allowedHosts の設定名と環境変数名を案内すること。
  it('names the new knob when a custom host is not listed', () => {
    const gate = rejectedGate(
      makeConfig({ settings: envSettings({ baseUrl: GATEWAY }) }),
    );
    expect(gate.notice).toContain('tools.webSearch.allowedHosts');
    expect(gate.notice).toContain('WEB_SEARCH_ALLOWED_HOSTS');
  });

  // 【補足】一覧に載っていても平文 HTTP は拒否すること（API キーを平文で送らない）。
  it('still rejects plaintext even when the host is listed', () => {
    const gate = rejectedGate(
      makeConfig({
        settings: envSettings({
          baseUrl: 'http://llm-gw.example.com/v1',
          allowedHosts: ['llm-gw.example.com'],
        }),
      }),
    );
    expect(gate.notice).toContain('https://');
  });

  // 【補足】'com' のようなドットを含まない指定は無視すること。TLD 全体を信頼してしまうのを防ぐ。
  it('ignores a dotless entry instead of trusting a whole TLD', () => {
    const gate = rejectedGate(
      makeConfig({
        settings: envSettings({ baseUrl: GATEWAY, allowedHosts: ['com'] }),
      }),
    );
    expect(gate.notice).toContain('not a DashScope-compatible endpoint');
  });

  it('never widens automatic derivation', () => {
    // The list expresses trust for an explicitly configured backend. A host
    // nobody declared must not be adopted by derivation, or it would receive
    // the main provider's key.
    // この一覧は、明示的に設定したバックエンドへの信頼を表すもの。誰も宣言していないホストを自動導出で
    // 採用してはならない。採用するとメインプロバイダーの API キーがそのホストへ送られてしまう。
    const gate = rejectedGate(
      makeConfig({
        settings: { allowedHosts: ['llm-gw.example.com'] },
        models: [
          {
            id: 'main-model',
            authType: 'openai',
            envKey: TEST_ENV_KEY,
            baseUrl: GATEWAY,
          },
        ],
        primaryModel: 'main-model',
      }),
    );
    expect(gate.silent).toBe(true);
    expect(gate.notice).toContain('no backend could be derived automatically');
  });
});

// 【補足】allowedHosts の正規化: 前後の空白除去・小文字化・重複除去を行い、空文字やドット無しの指定を捨てる。
describe('normalizeWebSearchAllowedHosts', () => {
  it('trims, lower-cases and de-duplicates', () => {
    expect(
      normalizeWebSearchAllowedHosts([
        '  LLM-GW.Example.com ',
        'llm-gw.example.com',
        '',
        'com',
      ]),
    ).toEqual(['llm-gw.example.com']);
  });

  it('treats undefined as empty', () => {
    expect(normalizeWebSearchAllowedHosts(undefined)).toEqual([]);
  });
});
