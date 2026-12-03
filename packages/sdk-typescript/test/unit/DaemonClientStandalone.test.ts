/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';
import {
  DaemonStandaloneCreationOutcomeUnknownError,
  DaemonStandaloneProtocolError,
  isStandaloneCreationOutcomeUnknown,
  parseStandaloneSession,
} from '../../src/daemon/standalone-sessions.js';

// 【補足】このファイルの役割: DaemonClient の「スタンドアロンセッション（standalone session）」API の
// ユニットテスト。スタンドアロンセッションとは、特定のプロジェクト（ワークスペース）に紐付かない会話
// （トップレベルの「New Chat」など）で、REST ルート `/standalone/...` で操作する。
// 実装: src/daemon/DaemonClient.ts（createStandaloneSession など）と
// src/daemon/standalone-sessions.ts（応答検証 parse* とエラー型）。設計: docs/design/standalone-daemon-sessions.md
// 主な検証観点:
//   1. capability ゲート: 各操作の前に GET /capabilities で機能対応を確認し、未対応なら
//      ルートを呼ばずに DaemonCapabilityMissingError で失敗する。
//   2. セッション ID（UUID）はクライアント側で生成・正規化（小文字化）してから送る。
//   3. 作成結果が「不明」（通信断・タイムアウト・不正応答など）な場合は、同じ ID で 1 回だけ
//      照会（exact lookup）して実際の状態を recovery に記録し、
//      DaemonStandaloneCreationOutcomeUnknownError で返す（二重作成を避けるため）。
//   4. デーモン応答は実行時に検証し、不正なら DaemonStandaloneProtocolError にする。

// 【補足】テストで使う固定のセッション ID（UUID v4 形式）と、その大文字版。
// 大文字版は「クライアントが小文字に正規化して送るか」を確認するのに使う。

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const UPPER_SESSION_ID = SESSION_ID.toUpperCase();

// 【補足】fetch モックが記録するリクエスト。body は文字列ボディのみ記録（JSON 送信の確認用）。
interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// 【補足】GET /capabilities の応答を作るヘルパー。
// enabled: standalone_sessions_v1（セッション操作全般）を含めるか。
// optionsEnabled: standalone_session_options_v1（作成時の選択肢取得）を含めるか。既定は enabled と同じ。
// スプレッド構文 `...(条件 ? [x] : [])` で条件付きで配列要素を追加している。
function capabilityResponse(
  enabled = true,
  optionsEnabled = enabled,
): Response {
  return jsonResponse(200, {
    v: 1,
    mode: 'serve',
    features: [
      ...(enabled ? ['standalone_sessions_v1'] : []),
      ...(optionsEnabled ? ['standalone_session_options_v1'] : []),
    ],
  });
}

// 【補足】GET /standalone/session-options の正常応答サンプル（現在のモデル、承認モード、プロバイダー一覧）。
// 関数にしているのは、各テストが新しいオブジェクトを受け取り、互いに影響しないようにするため。
function standaloneOptions() {
  return {
    v: 1,
    initialized: true,
    current: { authType: 'openai', modelId: 'qwen-test' },
    approvalMode: 'default',
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'qwen-test',
            baseModelId: 'qwen-test',
            name: 'Qwen Test',
            contextLimit: 131072,
            modalities: { image: true },
            isCurrent: true,
            isRuntime: false,
            configOptions: [],
          },
        ],
      },
    ],
  };
}

// 【補足】セッション一覧・照会で返る概要（summary）。context.kind が 'standalone' であることが必須。
function standaloneSummary(sessionId = SESSION_ID) {
  return {
    sessionId,
    workspaceCwd: '/conversations',
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    displayName: 'Standalone',
  };
}

// 【補足】作成（POST /standalone/sessions）の応答。概要に加えて、接続状態（attached）、作成した
// クライアント ID、プロジェクトレス出力ディレクトリ（会話ごとの作業用ディレクトリ）とその状態を含む。
function standaloneSession(sessionId = SESSION_ID) {
  return {
    ...standaloneSummary(sessionId),
    attached: false,
    clientId: 'client-1',
    projectlessOutputDirectory: '/conversations/conversation-hash',
    workingDirectory: { state: 'ready' },
  };
}

// 【補足】load / resume（既存セッションの復元）の応答。attached: true、セッション状態 state、
// 最後のイベント ID（lastEventId、以降のイベントを再生・購読する起点）を含む。
function restoredStandaloneSession(sessionId = SESSION_ID) {
  return {
    ...standaloneSession(sessionId),
    attached: true,
    state: {},
    lastEventId: 4,
  };
}

// 【補足】リクエストを calls に記録し、応答は reply 関数で決める fetch モック。
// reply が例外を投げたり、中断されるまで解決しない Promise を返したりすることで、
// 通信断やタイムアウトを再現できる。
function recordingFetch(
  reply: (req: CapturedRequest) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const request = {
        url,
        method: init?.method ?? 'GET',
        headers,
        body: typeof init?.body === 'string' ? init.body : null,
        ...(init?.signal ? { signal: init.signal } : {}),
      };
      calls.push(request);
      return reply(request);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

describe('DaemonClient standalone sessions', () => {
  // 【補足】一部のテストは vi.stubGlobal で crypto を差し替えるので、毎回元に戻す。
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】startupConfig（モデル・推論強度の初期指定）を使う作成では、session_startup_config
  // capability も事前確認（preflight）すること。未対応なら作成リクエストを送らずに失敗し、
  // 呼ばれたのは /capabilities だけになる。テスト名の「outside creation recovery」は、
  // この失敗が「作成結果不明」の回復処理の対象にならない（そもそも送信していない）という意味。
  it('preflights startup capability outside creation recovery', async () => {
    const { fetch, calls } = recordingFetch(() => capabilityResponse());
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.createStandaloneSession({
        startupConfig: {
          modelServiceId: 'gpt-5.4(openai)',
          reasoningEffort: 'high',
        },
      }),
    ).rejects.toMatchObject({ name: 'DaemonCapabilityMissingError' });
    expect(calls.every((call) => call.url.endsWith('/capabilities'))).toBe(
      true,
    );
  });

  // 【補足】startupConfig がそのまま POST ボディに入り、応答の startupConfigApplied
  // （実際に適用された設定と、有効になった推論設定 effectiveReasoning）が呼び出し側に返ること。
  it('serializes and confirms standalone startup selection', async () => {
    const startupConfig = {
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'high' as const,
    };
    const startupConfigApplied = {
      ...startupConfig,
      effectiveReasoning: { state: 'enabled', effort: 'high' },
    };
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? jsonResponse(200, {
            v: 1,
            features: ['standalone_sessions_v1', 'session_startup_config'],
          })
        : jsonResponse(200, {
            ...standaloneSession(),
            modelApplied: true,
            startupConfigApplied,
          }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    expect(
      (
        await client.createStandaloneSession({
          sessionId: SESSION_ID,
          startupConfig,
        })
      ).startupConfigApplied,
    ).toEqual(startupConfigApplied);
    expect(
      JSON.parse(calls.find((call) => call.method === 'POST')!.body!),
    ).toEqual({
      sessionId: SESSION_ID,
      startupConfig,
    });
  });

  // 【補足】推論強度を指定しない（モデルのみ）場合、確認応答に推論関連のフィールドが無くても受理すること。
  it('accepts a model-only standalone confirmation without reasoning fields', async () => {
    const startupConfig = { modelServiceId: 'gpt-4.1(openai)' };
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? jsonResponse(200, {
            v: 1,
            features: ['standalone_sessions_v1', 'session_startup_config'],
          })
        : jsonResponse(200, {
            ...standaloneSession(),
            modelApplied: true,
            startupConfigApplied: startupConfig,
          }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    expect(
      (
        await client.createStandaloneSession({
          sessionId: SESSION_ID,
          startupConfig,
        })
      ).startupConfigApplied,
    ).toEqual(startupConfig);
    expect(
      JSON.parse(calls.find((call) => call.method === 'POST')!.body!),
    ).toEqual({ sessionId: SESSION_ID, startupConfig });
  });

  // 【補足】サーバーが作成に成功したと明確に応答したのに、startupConfigApplied が無い（undefined）
  // または要求と食い違う（effort が 'high' でなく 'medium'）場合は「did not confirm」で失敗すること。
  // 結果は確定している（不明ではない）ので、照会による回復（GET /standalone/...）は行わない。
  it.each([
    undefined,
    {
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'high',
      effectiveReasoning: { state: 'enabled', effort: 'medium' },
    },
  ])(
    'rejects a definite unconfirmed standalone result without recovery',
    async (startupConfigApplied) => {
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              features: ['standalone_sessions_v1', 'session_startup_config'],
            })
          : jsonResponse(200, {
              ...standaloneSession(),
              modelApplied: true,
              startupConfigApplied,
            }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.createStandaloneSession({
          sessionId: SESSION_ID,
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
        }),
      ).rejects.toThrow('did not confirm');
      expect(
        calls.filter(
          (call) => call.method === 'GET' && call.url.includes('/standalone/'),
        ),
      ).toEqual([]);
    },
  );

  // 【補足】選択肢取得には専用 capability（standalone_session_options_v1）が必要。
  // セッション機能があっても options 用 capability が無ければ、ルートを呼ばずに失敗すること。
  it('gates standalone options with their dedicated capability', async () => {
    const { fetch, calls } = recordingFetch(() =>
      capabilityResponse(true, false),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.getStandaloneSessionOptions()).rejects.toMatchObject({
      name: 'DaemonCapabilityMissingError',
      capability: 'standalone_session_options_v1',
    });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/capabilities',
    ]);
  });

  // 【補足】capability 確認後に GET /standalone/session-options を呼び、検証済みの値を返すこと。
  it('reads and validates standalone options', async () => {
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, standaloneOptions()),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.getStandaloneSessionOptions()).resolves.toEqual(
      standaloneOptions(),
    );
    expect(calls[1]).toMatchObject({
      url: 'http://daemon/standalone/session-options',
      method: 'GET',
    });
  });

  // 【補足】選択肢応答の実行時検証。各ケースは [不正な応答ボディ, エラーメッセージに含まれるべき文字列]。
  // - workspaceCwd / acpChannelLive: ワークスペース内部情報が漏れていたら拒否
  // - v: 2: 未知のスキーマバージョン
  // - providers / errors の型違い、不正な status / approvalMode、visionModelId や isCurrent の型違い
  // TypeScript の型はコンパイル時にしか効かないので、外部から来た JSON は実行時に検証する必要がある。
  it.each([
    [
      { ...standaloneOptions(), workspaceCwd: '/conversations' },
      'workspace internals',
    ],
    [{ ...standaloneOptions(), acpChannelLive: true }, 'workspace internals'],
    [{ ...standaloneOptions(), v: 2 }, 'expected v=1'],
    [{ ...standaloneOptions(), providers: null }, 'expected providers[]'],
    [{ ...standaloneOptions(), errors: {} }, 'expected errors[]'],
    [
      {
        ...standaloneOptions(),
        errors: [{ kind: 'a', status: 'degraded' }],
      },
      'invalid status',
    ],
    [
      { ...standaloneOptions(), approvalMode: 'yolo-plus' },
      'invalid approvalMode',
    ],
    [
      {
        ...standaloneOptions(),
        current: { modelId: 'q', visionModelId: 7 },
      },
      'expected visionModelId string',
    ],
    [
      {
        ...standaloneOptions(),
        providers: [
          {
            ...standaloneOptions().providers[0],
            models: [
              {
                ...standaloneOptions().providers[0]!.models[0],
                isCurrent: 'yes',
              },
            ],
          },
        ],
      },
      'expected isCurrent boolean',
    ],
  ])('rejects malformed standalone options: %s', async (body, detail) => {
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, body),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.getStandaloneSessionOptions()).rejects.toEqual(
      expect.objectContaining<Partial<DaemonStandaloneProtocolError>>({
        name: 'DaemonStandaloneProtocolError',
        message: expect.stringContaining(detail),
      }),
    );
  });

  // 【補足】standalone_sessions_v1 が無いデーモンでは一覧取得もルートを呼ばずに失敗すること。
  it('gates standalone operations before calling their routes', async () => {
    const { fetch, calls } = recordingFetch(() => capabilityResponse(false));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.listStandaloneSessions()).rejects.toMatchObject({
      name: 'DaemonCapabilityMissingError',
      capability: 'standalone_sessions_v1',
    });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/capabilities',
    ]);
  });

  // 【補足】個別取得（get）とエクスポート（export）も同様に capability ゲートされること。
  // 各ケースは [名前, 操作を実行する関数]。
  it.each([
    ['get', (client: DaemonClient) => client.getStandaloneSession(SESSION_ID)],
    [
      'export',
      (client: DaemonClient) => client.exportStandaloneSession(SESSION_ID),
    ],
  ])(
    'gates standalone %s before calling its route',
    async (_name, operation) => {
      const { fetch, calls } = recordingFetch(() => capabilityResponse(false));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(operation(client)).rejects.toMatchObject({
        name: 'DaemonCapabilityMissingError',
        capability: 'standalone_sessions_v1',
      });
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
        '/capabilities',
      ]);
    },
  );

  // 【補足】一覧取得でオプション未指定なら、クエリ文字列を付けないこと（空の `?` や undefined 値を送らない）。
  it('omits optional list query parameters when no options are provided', async () => {
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, { sessions: [] }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await client.listStandaloneSessionsPage();

    expect(calls[1]?.url).toBe('http://daemon/standalone/sessions');
  });

  // 【補足】sessionId 未指定の作成では、クライアントが UUID v4 を生成して POST ボディに含めること。
  // 正規表現は UUID v4 の形式（13 文字目が '4'、17 文字目が 8/9/a/b）を確認している。
  // ID をクライアントで先に決めるのは、通信断で結果が分からなくなっても同じ ID で照会できるようにするため。
  // また、cwd / workspaceCwd などワークスペース用のフィールドを送らないことも確認する。
  it('generates the UUID before create and sends only standalone fields', async () => {
    const { fetch, calls } = recordingFetch((request) => {
      if (request.url.endsWith('/capabilities')) return capabilityResponse();
      const body = JSON.parse(request.body ?? '{}') as { sessionId: string };
      return jsonResponse(200, standaloneSession(body.sessionId));
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const created = await client.createStandaloneSession({
      modelServiceId: 'qwen-prod',
      approvalMode: 'default',
    });

    const request = calls[1];
    const body = JSON.parse(request?.body ?? '{}') as Record<string, unknown>;
    expect(request).toMatchObject({
      url: 'http://daemon/standalone/sessions',
      method: 'POST',
    });
    expect(body).toEqual({
      sessionId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      ),
      modelServiceId: 'qwen-prod',
      approvalMode: 'default',
    });
    expect(body).not.toHaveProperty('cwd');
    expect(body).not.toHaveProperty('workspaceCwd');
    expect(created.sessionId).toBe(body['sessionId']);
  });

  // 【補足】crypto.randomUUID が無い環境（古いブラウザや非セキュアコンテキスト）でも、
  // crypto.getRandomValues で 16 バイトを得て UUID v4 を組み立てられること。
  // 乱数を全 0x00 / 全 0xff に固定し、バージョン（4）とバリアント（8〜b）のビットが
  // 正しく設定されることを境界値で確認する。
  it.each([
    [0x00, '00000000-0000-4000-8000-000000000000'],
    [0xff, 'ffffffff-ffff-4fff-bfff-ffffffffffff'],
  ])(
    'creates a UUID without randomUUID from random byte %i',
    async (byte, id) => {
      const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(byte));
      vi.stubGlobal('crypto', { getRandomValues });
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? capabilityResponse()
          : jsonResponse(200, standaloneSession(id)),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const created = await client.createStandaloneSession();

      expect(getRandomValues).toHaveBeenCalledOnce();
      expect(getRandomValues.mock.calls[0]?.[0]).toHaveLength(16);
      expect(calls[1]).toMatchObject({
        url: 'http://daemon/standalone/sessions',
        method: 'POST',
        body: JSON.stringify({ sessionId: id }),
      });
      expect(created.sessionId).toBe(id);
    },
  );

  // 【補足】呼び出し側が ID を渡した場合は crypto 自体が無くても動き、ID は小文字に正規化されて送られること。
  it('preserves a caller UUID without requiring browser crypto', async () => {
    vi.stubGlobal('crypto', undefined);
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, standaloneSession()),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const created = await client.createStandaloneSession({
      sessionId: UPPER_SESSION_ID,
    });

    expect(created.sessionId).toBe(SESSION_ID);
    expect(calls[1]?.body).toBe(JSON.stringify({ sessionId: SESSION_ID }));
  });

  // 【補足】作成応答の modelApplied（指定モデルが実際に適用されたか）が呼び出し側に見えること。
  it('exposes modelApplied from the create response', async () => {
    const { fetch } = recordingFetch((request) => {
      if (request.url.endsWith('/capabilities')) return capabilityResponse();
      const body = JSON.parse(request.body ?? '{}') as { sessionId: string };
      return jsonResponse(200, {
        ...standaloneSession(body.sessionId),
        modelApplied: false,
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const created = await client.createStandaloneSession({
      modelServiceId: 'qwen-prod',
    });

    expect(created.modelApplied).toBe(false);
  });

  // 【補足】parseStandaloneSession を直接呼び、modelApplied が boolean でなければ
  // DaemonStandaloneProtocolError（メッセージに期待した型を含む）になることを確認する。
  it('rejects a create response with a non-boolean modelApplied', () => {
    expect(() =>
      parseStandaloneSession(
        { ...standaloneSession(), modelApplied: 'yes' },
        'POST /standalone/sessions',
      ),
    ).toThrow(DaemonStandaloneProtocolError);
    expect(() =>
      parseStandaloneSession(
        { ...standaloneSession(), modelApplied: 'yes' },
        'POST /standalone/sessions',
      ),
    ).toThrow(/expected modelApplied boolean/);
  });

  // 【補足】任意フィールド lastUserPromptAt（最後にユーザーが発言した時刻）が、
  // 個別取得・一覧の両方の検証を通過して保持されること。無いセッションには勝手に付与されないこと。
  it('preserves optional last user prompt time through standalone summary validation', async () => {
    const summary = {
      ...standaloneSummary(),
      lastUserPromptAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
    };
    const { fetch } = recordingFetch(({ url }) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/capabilities') return capabilityResponse();
      return jsonResponse(
        200,
        pathname === '/standalone/sessions'
          ? {
              sessions: [
                summary,
                standaloneSummary('660e8400-e29b-41d4-a716-446655440001'),
              ],
            }
          : summary,
      );
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    expect(await client.getStandaloneSession(SESSION_ID)).toEqual(summary);
    const page = await client.listStandaloneSessionsPage();
    expect(page.sessions[0]).toEqual(summary);
    expect(page.sessions[1]).not.toHaveProperty('lastUserPromptAt');
  });

  // 【補足】大文字の ID を渡しても全ルートで小文字に正規化されたパスが使われることと、
  // スタンドアロン API 一式（作成・一覧・取得・load・resume・ディレクトリ修復・リネーム・
  // エクスポート・アーカイブ・アーカイブ解除・削除）の HTTP メソッド/パス/クエリ/ボディ/
  // クライアント ID ヘッダーをまとめて確認する。
  // モック fetch は URL パスで応答を振り分け、想定外の URL には 500 を返す。
  // 注意点: load の timeoutMs はクライアント側の設定なのでボディに含まれない。
  // エクスポートは JSON ではなく Markdown 本文と Content-Disposition のファイル名を返す。
  it('canonicalizes a caller UUID and exercises the complete route family', async () => {
    const { fetch, calls } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (
        url.pathname === '/standalone/sessions' &&
        request.method === 'POST'
      ) {
        return jsonResponse(200, standaloneSession());
      }
      if (url.pathname === '/standalone/sessions' && request.method === 'GET') {
        return jsonResponse(200, {
          sessions: [standaloneSummary()],
          nextCursor: 'next',
        });
      }
      if (
        url.pathname === `/standalone/sessions/${SESSION_ID}` &&
        request.method === 'GET'
      ) {
        return jsonResponse(200, standaloneSummary());
      }
      if (url.pathname.endsWith('/load')) {
        return jsonResponse(200, restoredStandaloneSession());
      }
      if (url.pathname.endsWith('/resume')) {
        return jsonResponse(200, restoredStandaloneSession());
      }
      if (url.pathname.endsWith('/repair-directory')) {
        return jsonResponse(200, {
          sessionId: SESSION_ID,
          projectlessOutputDirectory: '/conversations/conversation-hash',
          workingDirectory: {
            state: 'recreated',
            warnings: ['Directory was recreated.'],
          },
        });
      }
      if (url.pathname.endsWith('/metadata')) {
        return jsonResponse(200, {
          sessionId: SESSION_ID,
          displayName: 'Renamed',
        });
      }
      if (url.pathname.endsWith('/export')) {
        return new Response('# transcript', {
          status: 200,
          headers: {
            'content-type': 'text/markdown',
            'content-disposition': 'attachment; filename="session.md"',
          },
        });
      }
      if (url.pathname.endsWith('/archive')) {
        return jsonResponse(200, {
          archived: [SESSION_ID],
          alreadyArchived: [],
          notFound: [],
          errors: [],
        });
      }
      if (url.pathname.endsWith('/unarchive')) {
        return jsonResponse(200, {
          unarchived: [SESSION_ID],
          alreadyActive: [],
          notFound: [],
          errors: [],
        });
      }
      if (url.pathname.endsWith('/delete')) {
        return jsonResponse(200, {
          removed: [SESSION_ID],
          notFound: [],
          errors: [],
          fileCleanupPending: [SESSION_ID],
        });
      }
      return jsonResponse(500, { error: `Unexpected ${request.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await client.createStandaloneSession({ sessionId: UPPER_SESSION_ID });
    await expect(
      client.listStandaloneSessionsPage({
        pageSize: 25,
        cursor: 'cursor',
        archiveState: 'archived',
      }),
    ).resolves.toMatchObject({ nextCursor: 'next' });
    await expect(
      client.getStandaloneSession(UPPER_SESSION_ID),
    ).resolves.toMatchObject({ context: { kind: 'standalone' } });
    await client.loadStandaloneSession(
      UPPER_SESSION_ID,
      {
        historyPageSize: 40,
        liveReplayMode: 'summary',
        hideInheritedHistory: true,
        approvalMode: 'default',
        timeoutMs: 5_000,
      },
      'client-load',
    );
    await client.resumeStandaloneSession(
      UPPER_SESSION_ID,
      { approvalMode: 'default' },
      'client-resume',
    );
    await client.repairStandaloneSessionDirectory(UPPER_SESSION_ID);
    await client.renameStandaloneSession(
      UPPER_SESSION_ID,
      'Renamed',
      'client-meta',
    );
    await expect(
      client.exportStandaloneSession(UPPER_SESSION_ID, { format: 'md' }),
    ).resolves.toEqual({
      content: '# transcript',
      filename: 'session.md',
      mimeType: 'text/markdown',
      format: 'md',
    });
    await client.archiveStandaloneSessions([UPPER_SESSION_ID]);
    await client.unarchiveStandaloneSessions([UPPER_SESSION_ID]);
    await client.deleteStandaloneSessions([UPPER_SESSION_ID]);

    const routeCalls = calls.filter(
      (call) => new URL(call.url).pathname !== '/capabilities',
    );
    expect(
      routeCalls.map((call) => ({
        method: call.method,
        path: new URL(call.url).pathname,
        query: new URL(call.url).search,
      })),
    ).toEqual([
      { method: 'POST', path: '/standalone/sessions', query: '' },
      {
        method: 'GET',
        path: '/standalone/sessions',
        query: '?cursor=cursor&size=25&archiveState=archived',
      },
      { method: 'GET', path: `/standalone/sessions/${SESSION_ID}`, query: '' },
      {
        method: 'POST',
        path: `/standalone/sessions/${SESSION_ID}/load`,
        query: '',
      },
      {
        method: 'POST',
        path: `/standalone/sessions/${SESSION_ID}/resume`,
        query: '',
      },
      {
        method: 'POST',
        path: `/standalone/sessions/${SESSION_ID}/repair-directory`,
        query: '',
      },
      {
        method: 'PATCH',
        path: `/standalone/sessions/${SESSION_ID}/metadata`,
        query: '',
      },
      {
        method: 'GET',
        path: `/standalone/sessions/${SESSION_ID}/export`,
        query: '?format=md',
      },
      { method: 'POST', path: '/standalone/sessions/archive', query: '' },
      { method: 'POST', path: '/standalone/sessions/unarchive', query: '' },
      { method: 'POST', path: '/standalone/sessions/delete', query: '' },
    ]);
    expect(JSON.parse(routeCalls[0]?.body ?? '{}')).toEqual({
      sessionId: SESSION_ID,
    });
    expect(JSON.parse(routeCalls[3]?.body ?? '{}')).toEqual({
      historyPageSize: 40,
      liveReplayMode: 'summary',
      hideInheritedHistory: true,
      approvalMode: 'default',
    });
    expect(routeCalls[3]?.headers['x-qwen-client-id']).toBe('client-load');
    expect(JSON.parse(routeCalls[4]?.body ?? '{}')).toEqual({
      approvalMode: 'default',
    });
    expect(routeCalls[4]?.headers['x-qwen-client-id']).toBe('client-resume');
    expect(JSON.parse(routeCalls[5]?.body ?? '{}')).toEqual({});
    expect(JSON.parse(routeCalls[6]?.body ?? '{}')).toEqual({
      displayName: 'Renamed',
    });
    expect(routeCalls[6]?.headers['x-qwen-client-id']).toBe('client-meta');
    expect(JSON.parse(routeCalls[8]?.body ?? '{}')).toEqual({
      sessionIds: [SESSION_ID],
    });
  });

  // 【補足】ID 照会で 202（まだ作成処理中）が返った場合、{ state: 'creating' } として返すこと。
  it('preserves exact lookup 202 creating responses', async () => {
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(202, { sessionId: SESSION_ID, state: 'creating' }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.getStandaloneSession(SESSION_ID)).resolves.toEqual({
      sessionId: SESSION_ID,
      state: 'creating',
    });
  });

  // 【補足】照会した ID と異なるセッションが返ってきたら、プロトコル違反として拒否すること。
  it('rejects an exact lookup response for a different session id', async () => {
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(
            200,
            standaloneSummary('550e8400-e29b-41d4-a716-446655440001'),
          ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.getStandaloneSession(SESSION_ID),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);
  });

  // 【補足】loadStandaloneSession の timeoutMs（25ms）がクライアント既定より優先されること。
  // 24ms 時点ではまだ中断されず、25ms ちょうどで TimeoutError になる境界を確認している。
  it('honors a standalone restore timeout override', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const { fetch } = recordingFetch((request) => {
        if (request.url.endsWith('/capabilities')) return capabilityResponse();
        signal = request.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal?.reason), {
            once: true,
          });
        });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const outcome = client
        .loadStandaloneSession(SESSION_ID, { timeoutMs: 25 })
        .catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(24);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】作成リクエストが通信レベルで失敗（connection reset）した場合の回復処理。
  // サーバー側で作成されたかどうか分からないため:
  //   1. 作成は再送しない（createAttempts が 1 のまま。再送すると二重作成や競合の恐れ）。
  //   2. 同じ ID で GET /standalone/sessions/<id> を 1 回だけ照会する。
  //   3. 見つかったので recovery.state = 'existing' として、
  //      DaemonStandaloneCreationOutcomeUnknownError で返す。
  // isStandaloneCreationOutcomeUnknown は、このエラーかどうかを判定する型ガード関数。
  it('performs one exact lookup after a transport-level unknown outcome', async () => {
    let createAttempts = 0;
    const { fetch, calls } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (url.pathname === '/standalone/sessions') {
        createAttempts += 1;
        throw new TypeError('connection reset');
      }
      return jsonResponse(200, standaloneSummary());
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const error = await client
      .createStandaloneSession({ sessionId: SESSION_ID })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(DaemonStandaloneCreationOutcomeUnknownError);
    expect(isStandaloneCreationOutcomeUnknown(error)).toBe(true);
    expect(error).toMatchObject({
      sessionId: SESSION_ID,
      recovery: {
        state: 'existing',
        session: { sessionId: SESSION_ID },
      },
    });
    expect(createAttempts).toBe(1);
    expect(
      calls.filter(
        (call) =>
          new URL(call.url).pathname === `/standalone/sessions/${SESSION_ID}`,
      ),
    ).toHaveLength(1);
  });

  // 【補足】回復のための照会自体も失敗（500）した場合は、recovery.state = 'unknown' とし、
  // 照会時のエラー（DaemonHttpError）を recovery.error に記録すること。
  it('reports unknown recovery when the exact lookup also fails', async () => {
    const { fetch } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (url.pathname === '/standalone/sessions') {
        throw new TypeError('connection reset');
      }
      return jsonResponse(500, {
        code: 'lookup_failed',
        error: 'Unavailable.',
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const error = await client
      .createStandaloneSession({ sessionId: SESSION_ID })
      .catch((reason: unknown) => reason);

    expect(error).toMatchObject({
      name: 'DaemonStandaloneCreationOutcomeUnknownError',
      sessionId: SESSION_ID,
      recovery: {
        state: 'unknown',
        sessionId: SESSION_ID,
        error: { name: 'DaemonHttpError', status: 500 },
      },
    });
  });

  // 【補足】ID を自動生成した作成がタイムアウト（fetchTimeoutMs: 10ms）した場合でも、
  // 生成した ID がエラーに入り、その ID で照会して回復できること。
  // randomUUID が使えない環境（crypto を getRandomValues のみに差し替え）でも同様に動くことを両方確認する。
  it.each([true, false])(
    'recovers the generated UUID after a create transport timeout (randomUUID available: %s)',
    async (randomUUIDAvailable) => {
      if (!randomUUIDAvailable) {
        vi.stubGlobal('crypto', {
          getRandomValues: globalThis.crypto.getRandomValues.bind(
            globalThis.crypto,
          ),
        });
      }
      let createAttempts = 0;
      let generatedSessionId: string | undefined;
      const { fetch } = recordingFetch((request) => {
        const url = new URL(request.url);
        if (url.pathname === '/capabilities') return capabilityResponse();
        if (url.pathname === '/standalone/sessions') {
          createAttempts += 1;
          generatedSessionId = (
            JSON.parse(request.body ?? '{}') as { sessionId: string }
          ).sessionId;
          return new Promise<Response>((_resolve, reject) => {
            request.signal?.addEventListener('abort', () => {
              reject(request.signal?.reason);
            });
          });
        }
        return jsonResponse(200, standaloneSummary(generatedSessionId));
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 10,
      });

      const error = await client
        .createStandaloneSession()
        .catch((reason: unknown) => reason);

      expect(error).toMatchObject({
        name: 'DaemonStandaloneCreationOutcomeUnknownError',
        sessionId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        ),
        recovery: {
          state: 'existing',
          session: { sessionId: expect.any(String) },
        },
      });
      expect(error).toHaveProperty('sessionId', generatedSessionId);
      expect(error).toHaveProperty(
        'recovery.session.sessionId',
        generatedSessionId,
      );
      expect(createAttempts).toBe(1);
    },
  );

  // 【補足】デーモン自身が「作成結果不明」を構造化エラー（code: standalone_creation_outcome_unknown）で
  // 返した場合も回復処理を行い、照会結果 202 を recovery.state = 'creating' として記録すること。
  // 元のエラー（500）は originalError に保持される。
  it('maps structured unknown outcome to an exact creating recovery', async () => {
    const { fetch } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (url.pathname === '/standalone/sessions') {
        return jsonResponse(500, {
          code: 'standalone_creation_outcome_unknown',
          sessionId: SESSION_ID,
          error: 'Creation outcome is unknown.',
        });
      }
      return jsonResponse(202, { sessionId: SESSION_ID, state: 'creating' });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.createStandaloneSession({ sessionId: SESSION_ID }),
    ).rejects.toMatchObject({
      name: 'DaemonStandaloneCreationOutcomeUnknownError',
      sessionId: SESSION_ID,
      recovery: { state: 'creating', sessionId: SESSION_ID },
      originalError: { status: 500 },
    });
  });

  // 【補足】200 だが内容が不正（context.kind が 'workspace'）な作成応答は、結果不明として扱うこと。
  // 照会が 404 なら recovery.state = 'absent'（作成されていない）となり、
  // originalError には応答検証エラー（DaemonStandaloneProtocolError）が入る。
  it('treats a malformed successful create as unknown and records 404 recovery', async () => {
    const { fetch } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') return capabilityResponse();
      if (url.pathname === '/standalone/sessions') {
        return jsonResponse(200, {
          ...standaloneSession(),
          context: { kind: 'workspace' },
        });
      }
      return jsonResponse(404, {
        code: 'standalone_session_not_found',
        sessionId: SESSION_ID,
        error: 'Not found.',
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const error = await client
      .createStandaloneSession({ sessionId: SESSION_ID })
      .catch((reason: unknown) => reason);

    expect(error).toMatchObject({
      name: 'DaemonStandaloneCreationOutcomeUnknownError',
      sessionId: SESSION_ID,
      recovery: { state: 'absent', sessionId: SESSION_ID },
      originalError: { name: 'DaemonStandaloneProtocolError' },
    });
  });

  // 【補足】409（競合）のように作成失敗が確定している場合は、回復処理（照会）をせず、
  // DaemonHttpError をそのまま投げること。calls が 2 件（capabilities + 作成）だけであることで照会なしを確認する。
  it('does not recover or wrap a definite create rejection', async () => {
    const { fetch, calls } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(409, {
            code: 'standalone_session_conflict',
            sessionId: SESSION_ID,
            error: 'Conflict.',
          }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const error = await client
      .createStandaloneSession({ sessionId: SESSION_ID })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(DaemonHttpError);
    expect(error).not.toBeInstanceOf(
      DaemonStandaloneCreationOutcomeUnknownError,
    );
    expect(calls).toHaveLength(2);
  });

  // 【補足】一覧にワークスペース由来（sourceType: 'workspace'）のセッションが混ざっていたら拒否すること。
  it('rejects malformed list responses at runtime', async () => {
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, {
            sessions: [
              {
                ...standaloneSummary(),
                sourceType: 'workspace',
              },
            ],
          }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.listStandaloneSessions()).rejects.toBeInstanceOf(
      DaemonStandaloneProtocolError,
    );
  });

  // 【補足】load 応答の state 型違いと、ディレクトリ修復応答の不正な状態（許されるのは 'ready' / 'recreated' のみで 'missing' は不可）を拒否すること。
  // response 変数を書き換えて、同じモックで複数の不正応答を順に試している。
  it('rejects malformed restore and directory responses at runtime', async () => {
    let response: unknown = {
      ...restoredStandaloneSession(),
      state: 'invalid',
    };
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, response),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.loadStandaloneSession(SESSION_ID),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);

    response = {
      sessionId: SESSION_ID,
      projectlessOutputDirectory: '/conversations/conversation-hash',
      workingDirectory: { state: 'missing' },
    };
    await expect(
      client.repairStandaloneSessionDirectory(SESSION_ID),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);
  });

  // 【補足】リネーム応答（displayName が数値）、アーカイブ応答（errors[].code が数値）、
  // アーカイブ解除応答（必須の errors 配列が欠落）、削除応答（fileCleanupPending が欠落）を
  // それぞれ拒否すること。
  it('rejects malformed metadata and batch responses at runtime', async () => {
    let response: unknown = { sessionId: SESSION_ID, displayName: 42 };
    const { fetch } = recordingFetch((request) =>
      request.url.endsWith('/capabilities')
        ? capabilityResponse()
        : jsonResponse(200, response),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.renameStandaloneSession(SESSION_ID, 'Renamed'),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);

    response = {
      archived: [SESSION_ID],
      alreadyArchived: [],
      notFound: [],
      errors: [{ sessionId: SESSION_ID, code: 42, message: 'bad' }],
    };
    await expect(
      client.archiveStandaloneSessions([SESSION_ID]),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);

    response = {
      unarchived: [SESSION_ID],
      alreadyActive: [],
      notFound: [],
    };
    await expect(
      client.unarchiveStandaloneSessions([SESSION_ID]),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);

    response = {
      removed: [SESSION_ID],
      notFound: [],
      errors: [],
    };
    await expect(
      client.deleteStandaloneSessions([SESSION_ID]),
    ).rejects.toBeInstanceOf(DaemonStandaloneProtocolError);
  });
});
