/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Settings } from '../../config/settings.js';
import {
  DEFAULT_LIVE_ENDPOINT,
  DEFAULT_LIVE_SHORTCUT,
  DEFAULT_LIVE_VOICE,
  DEFAULT_LIVE_VOICE_MODEL,
  findLiveRealtimeRoute,
  listLiveRealtimeRoutes,
  LiveProviderConfigError,
  normalizeLiveRealtimeEndpoint,
  readLiveVoiceConfiguration,
  resolveLiveProviderCredential,
} from './provider-credentials.js';

// 【補足】このファイルの役割: Live 音声（Realtime API）用の設定読み取りと資格情報（API キー・接続先）解決
// を検証するテスト。対象は ./provider-credentials.ts。
// - readLiveVoiceConfiguration(): settings.experimental.liveVoice を既定値付きで読む
// - resolveLiveProviderCredential(): Live 専用の API キーと WebSocket 接続先を決める。
//   チャット用モデル/プロバイダー設定には依存しない。apiKey は列挙不可（non-enumerable）で JSON に出ない
// - modelProviders の realtimeOnly ルート（baseUrl と envKey を持つ）経由の解決と、その優先順位
// - normalizeLiveRealtimeEndpoint(): https の baseUrl を wss の Realtime URL に変換し、
//   DashScope 以外・平文 ws・URL 内の資格情報を拒否する（キー漏えい防止の安全策）
// 主な呼び出し元は Live のセッション起動処理（live-session-coordinator.ts / live-setup-controller.ts 等）。

// 【補足】Live が有効で専用 API キーが設定済みの Settings を作るヘルパー。
// overrides でトップレベルのキー（experimental, env, model など）を丸ごと差し替えられる。

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    experimental: {
      liveVoice: {
        enabled: true,
        apiKey: 'settings-secret',
      },
    },
    ...overrides,
  } as Settings;
}

describe('Live provider credentials', () => {
  // 【補足】設定が空のとき、無効状態＋既定のモデル/接続先/声/ショートカットになること。
  it('applies the documented Live defaults', () => {
    expect(readLiveVoiceConfiguration({} as Settings)).toEqual({
      enabled: false,
      model: DEFAULT_LIVE_VOICE_MODEL,
      endpoint: DEFAULT_LIVE_ENDPOINT,
      voice: DEFAULT_LIVE_VOICE,
      shortcut: DEFAULT_LIVE_SHORTCUT,
    });
    expect(DEFAULT_LIVE_SHORTCUT).toBe('Command+E');
  });

  // 【補足】ショートカットに空文字を設定したら「オフ」の意味として保持され、既定値（Command+E）に
  // 置き換わらないこと。空文字を「未設定」と誤認すると、ユーザーが無効化したショートカットが復活してしまう。
  it('preserves an empty shortcut as Off', () => {
    expect(
      readLiveVoiceConfiguration({
        experimental: { liveVoice: { shortcut: '' } },
      } as Settings).shortcut,
    ).toBe('');
  });

  // 【補足】専用キーが解決されること、かつ apiKey が列挙不可なので JSON.stringify や Object.keys に
  // 出てこないこと（ログやレスポンスへの秘密情報の混入防止）。
  it('resolves the dedicated Realtime credential', () => {
    const resolved = resolveLiveProviderCredential(settings());

    expect(resolved).toMatchObject({
      realtimeModel: DEFAULT_LIVE_VOICE_MODEL,
      endpoint: DEFAULT_LIVE_ENDPOINT,
    });
    expect(resolved.apiKey).toBe('settings-secret');
    expect(JSON.stringify(resolved)).not.toContain('settings-secret');
    expect(Object.keys(resolved)).not.toContain('apiKey');
  });

  // 【補足】セットアップ画面で入力された候補キーを、保存前に一度だけ試すケース。
  // allowDisabled: true なので Live が無効でも解決でき、渡したキーが使われる。
  it('accepts a one-shot key override while validating enablement', () => {
    const resolved = resolveLiveProviderCredential(
      settings({ experimental: { liveVoice: { enabled: false } } }),
      {
        apiKey: 'candidate-secret',
        allowDisabled: true,
      },
    );

    expect(resolved.apiKey).toBe('candidate-secret');
    expect(JSON.stringify(resolved)).not.toContain('candidate-secret');
  });

  // 【補足】チャット用に選択中のモデル名や baseUrl が Live の解決結果に混ざらないこと。
  it('does not consult the selected chat model or provider entries', () => {
    const resolved = resolveLiveProviderCredential(
      settings({
        model: {
          name: 'unrelated-selected-model',
          baseUrl: 'https://unrelated.example/v1',
        },
        modelProviders: {},
      }),
    );

    expect(resolved.realtimeModel).toBe(DEFAULT_LIVE_VOICE_MODEL);
    expect(JSON.stringify(resolved)).not.toContain('unrelated.example');
  });

  // 【補足】専用キーが空なら、チャット用の DASHSCOPE_API_KEY があっても流用せずエラーにすること。
  it('requires the dedicated key instead of a chat-provider env key', () => {
    const input = settings({
      experimental: { liveVoice: { enabled: true, apiKey: '' } },
      env: { DASHSCOPE_API_KEY: 'chat-secret' },
    });

    expect(() => resolveLiveProviderCredential(input)).toThrow(
      /not configured/,
    );
  });

  // 【補足】危険な接続先を拒否するテーブル駆動テスト:
  // 平文 ws://（盗聴される）、クエリにトークンを含む URL（ログに秘密が残る）、DashScope 以外のホスト（キーを外部へ送ってしまう）。
  it.each([
    [
      'plaintext realtime endpoint',
      'ws://dashscope.aliyuncs.com/api-ws/v1/realtime',
    ],
    [
      'credential-bearing realtime URL',
      'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?token=secret',
    ],
    ['foreign realtime endpoint', 'wss://example.com/realtime'],
  ])('rejects %s', (_name, endpoint) => {
    const input = settings({
      experimental: {
        liveVoice: {
          enabled: true,
          apiKey: 'settings-secret',
          endpoint,
        },
      },
    });

    expect(() => resolveLiveProviderCredential(input)).toThrow(
      LiveProviderConfigError,
    );
  });

  // 【補足】キー未設定のエラーが「not configured」という一般的な文言であることを確認する。
  it('does not expose a missing or configured secret in errors', () => {
    const input = settings({
      experimental: { liveVoice: { enabled: true, apiKey: '' } },
    });
    expect(() => resolveLiveProviderCredential(input)).toThrow(
      /not configured/,
    );
  });

  // 【補足】modelProviders に登録された realtimeOnly ルート経由の解決を検証するグループ。
  // ルートは「baseUrl から接続先を導出し、envKey が指す環境変数からキーを読む」方式で、
  // liveVoice.model がルート ID（または "provider:modelId"）に一致したときに使われる。
  describe('realtimeOnly routes', () => {
    // 【補足】テスト用の標準ルート定義（openai プロバイダー配下に置く）。
    const route = {
      id: 'qwen3.5-omni-plus-realtime',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      envKey: 'DASHSCOPE_API_KEY',
      realtimeOnly: true,
    };

    // 【補足】ルートを含む Settings を作るヘルパー。liveVoice の model は既定でルート ID。
    // providers を差し替えるとルート定義の異常系を、extra で env ブロック等を追加できる。
    function routed(
      liveVoice: Record<string, unknown> = {},
      providers: Record<string, unknown[]> = { openai: [route] },
      extra: Partial<Settings> = {},
    ): Settings {
      return {
        experimental: {
          liveVoice: { enabled: true, model: route.id, ...liveVoice },
        },
        modelProviders: providers,
        ...extra,
      } as unknown as Settings;
    }

    // 【補足】基本形: baseUrl（https の compatible-mode）から wss の Realtime URL を導出し、
    // 渡された env から envKey のキーを読む（前後の空白は trim される）。
    it('takes the endpoint from baseUrl and the key from envKey', () => {
      const credential = resolveLiveProviderCredential(routed(), {
        env: { DASHSCOPE_API_KEY: ' env-secret ' },
      });
      expect(credential).toEqual({
        endpoint: DEFAULT_LIVE_ENDPOINT,
        realtimeModel: route.id,
        voice: DEFAULT_LIVE_VOICE,
      });
      expect(credential.apiKey).toBe('env-secret');
    });

    // 【補足】ルートが見つかった場合、liveVoice 直下の旧来の apiKey/endpoint より優先されること。
    it('prefers the route over the free-standing endpoint and key', () => {
      const credential = resolveLiveProviderCredential(
        routed(
          {
            apiKey: 'legacy-secret',
            endpoint: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
          },
          undefined,
        ),
        { env: { DASHSCOPE_API_KEY: 'env-secret' } },
      );
      expect(credential.endpoint).toBe(DEFAULT_LIVE_ENDPOINT);
      expect(credential.apiKey).toBe('env-secret');
    });

    // 【補足】process.env を一時的に書き換え、env 引数を渡さなければそれが読まれないことを確認する。
    // finally で元の値に戻し、他のテストへ影響させない。
    it('never reads the process environment on its own', () => {
      const previous = process.env['DASHSCOPE_API_KEY'];
      process.env['DASHSCOPE_API_KEY'] = 'ambient-secret';
      try {
        // No `env` passed: the ambient variable must not be picked up.
        // `env` を渡していないので、プロセスの環境変数（ambient）は拾われてはならない。
        // 【補足】環境変数の読み取り元を呼び出し側が明示的に渡す設計で、意図しないキーの流用を防ぐ。
        expect(() => resolveLiveProviderCredential(routed())).toThrow(
          /requires DASHSCOPE_API_KEY/,
        );
      } finally {
        if (previous === undefined) delete process.env['DASHSCOPE_API_KEY'];
        else process.env['DASHSCOPE_API_KEY'] = previous;
      }
    });

    // 【補足】渡した env にキーが無ければ、settings の env ブロックから読むこと。
    it('falls back to the settings env block for the key', () => {
      const credential = resolveLiveProviderCredential(
        routed({}, undefined, {
          env: { DASHSCOPE_API_KEY: 'settings-env-secret' },
        } as Partial<Settings>),
        { env: {} },
      );
      expect(credential.apiKey).toBe('settings-env-secret');
    });

    // 【補足】ルート使用時にキーが無い場合、旧来の apiKey に黙ってフォールバックせず、
    // 足りない環境変数名をエラーで示すこと。
    it('names the missing variable instead of using the legacy key', () => {
      expect(() =>
        resolveLiveProviderCredential(routed({ apiKey: 'legacy-secret' }), {
          env: {},
        }),
      ).toThrow(/requires DASHSCOPE_API_KEY/);
    });

    // 【補足】envKey が 'constructor' のような Object.prototype のメンバー名でも、
    // env['constructor']（= Object 関数）を誤ってキーとして読まないこと（hasOwn で判定している確認）。
    it('does not read an envKey that names an Object.prototype member', () => {
      expect(() =>
        resolveLiveProviderCredential(
          routed({}, { openai: [{ ...route, envKey: 'constructor' }] }),
          { env: {} },
        ),
      ).toThrow(/requires constructor/);
    });

    // 【補足】baseUrl から導出した接続先にも DashScope の許可リスト（allow-list）が適用されること。
    it('keeps the DashScope allow-list for a derived endpoint', () => {
      expect(() =>
        resolveLiveProviderCredential(
          routed(
            {},
            {
              openai: [{ ...route, baseUrl: 'https://gateway.example.com/v1' }],
            },
          ),
          { env: { DASHSCOPE_API_KEY: 'env-secret' } },
        ),
      ).toThrow(/supported secure DashScope WebSocket endpoint/);
      // http would derive ws://, which the allow-list also refuses.
      // http の baseUrl からは ws:// が導出されるが、これも許可リストで拒否される。
      expect(() =>
        resolveLiveProviderCredential(
          routed(
            {},
            {
              openai: [
                {
                  ...route,
                  baseUrl: 'http://dashscope.aliyuncs.com/compatible-mode/v1',
                },
              ],
            },
          ),
          { env: { DASHSCOPE_API_KEY: 'env-secret' } },
        ),
      ).toThrow(LiveProviderConfigError);
    });

    // 【補足】ルート定義に baseUrl / envKey が欠けていれば設定エラーになること。
    it('requires baseUrl and envKey on the route', () => {
      expect(() =>
        resolveLiveProviderCredential(
          routed({}, { openai: [{ id: route.id, realtimeOnly: true }] }),
          { env: {} },
        ),
      ).toThrow(/must declare baseUrl and envKey/);
    });

    // 【補足】ID が同じでも realtimeOnly でないエントリ（通常のチャット用モデル）はルートとみなさないこと。
    it('ignores a same-id entry that is not realtimeOnly', () => {
      const input = routed(
        { apiKey: 'legacy-secret' },
        { openai: [{ ...route, realtimeOnly: undefined }] },
      );
      expect(listLiveRealtimeRoutes(input)).toEqual([]);
      // Falls through to the unchanged free-standing path.
      // 従来どおりの liveVoice 直下の設定（free-standing）による解決にフォールスルーする。
      expect(resolveLiveProviderCredential(input, { env: {} }).apiKey).toBe(
        'legacy-secret',
      );
    });

    it('fails a provider-qualified selector that names no route instead of falling back', () => {
      // Route deleted / flag dropped / typo: the stored legacy key and
      // endpoint must not be picked up silently.
      // ルートが削除された / realtimeOnly フラグが外れた / タイプミス、のいずれでも、
      // 保存済みの旧キーと接続先を黙って使ってはいけない。
      // 【補足】"openai:..." のようにプロバイダーを明示した指定はルート利用の意思表示なので、見つからなければエラーにする。
      const input = routed(
        { model: `openai:${route.id}`, apiKey: 'legacy-secret' },
        { openai: [{ ...route, realtimeOnly: undefined }] },
      );
      expect(() => resolveLiveProviderCredential(input, { env: {} })).toThrow(
        /names no realtimeOnly route under modelProviders\.openai/,
      );
    });

    // 【補足】コロンを含んでいても、前半が modelProviders に存在するプロバイダー名でなければ
    // 単なるモデル ID として扱い、従来の liveVoice 直下のキーで解決すること。
    it('keeps treating an id that merely contains a colon as a bare id', () => {
      const credential = resolveLiveProviderCredential(
        routed({ model: 'vendor:custom-realtime', apiKey: 'legacy-secret' }),
        { env: {} },
      );
      expect(credential.realtimeModel).toBe('vendor:custom-realtime');
      expect(credential.apiKey).toBe('legacy-secret');
    });

    // 【補足】ルートが見つからず旧来のキーも無いときは「ルートに一致しない」と分かるエラーにすること
    // （タイプミスに気づけるようにするため）。
    it('says the route was not found when the free-standing key is missing', () => {
      expect(() =>
        resolveLiveProviderCredential(routed({ model: 'mistyped-id' }), {
          env: { DASHSCOPE_API_KEY: 'env-secret' },
        }),
      ).toThrow(/'mistyped-id' matches no realtimeOnly route/);
    });

    // 【補足】同じモデル ID のルートが複数プロバイダーにある場合、ID だけでは曖昧なのでエラー。
    // "dashscope-intl:<id>" のようにプロバイダーを付ければ一意に解決でき、そのプロバイダーの接続先が使われる。
    it('resolves provider:modelId and refuses an ambiguous bare id', () => {
      const input = routed(
        {},
        {
          openai: [route],
          'dashscope-intl': [
            {
              ...route,
              baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
            },
          ],
        },
      );
      expect(() => findLiveRealtimeRoute(input, route.id)).toThrow(
        /more than one realtimeOnly route/,
      );
      expect(
        findLiveRealtimeRoute(input, `dashscope-intl:${route.id}`),
      ).toMatchObject({ provider: 'dashscope-intl' });
      const credential = resolveLiveProviderCredential(
        routed(
          { model: `dashscope-intl:${route.id}` },
          input.modelProviders as never,
        ),
        { env: { DASHSCOPE_API_KEY: 'env-secret' } },
      );
      expect(credential.endpoint).toBe(
        'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
      );
      // The upstream sees the bare model id, not the selector.
      // 上流（Realtime API）に送るのは "provider:" を外した素のモデル ID であり、セレクター文字列ではない。
      expect(credential.realtimeModel).toBe(route.id);
    });
  });

  // 【補足】liveVoice.endpoint に https の baseUrl が保存されていても、wss の Realtime URL に変換して使うこと。
  it('connects a stored base URL through its Realtime endpoint', () => {
    const credential = resolveLiveProviderCredential(
      settings({
        experimental: {
          liveVoice: {
            enabled: true,
            apiKey: 'settings-secret',
            endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
          },
        },
      } as Partial<Settings>),
    );
    expect(credential.endpoint).toBe(
      'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
    );
  });

  // 【補足】接続先文字列の正規化。受け入れ例: wss はそのまま、https の compatible-mode は
  // /api-ws/v1/realtime へ変換、前後空白と末尾スラッシュは除去、https の realtime パスは wss 化。
  describe('normalizeLiveRealtimeEndpoint', () => {
    it.each([
      [
        'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
        'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
      ],
      [
        'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
      ],
      [
        '  https://llm-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/  ',
        'wss://llm-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
      ],
      [
        'https://dashscope.aliyuncs.com/api-ws/v1/realtime',
        'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
      ],
    ])('accepts %s', (input, expected) => {
      expect(normalizeLiveRealtimeEndpoint(input)).toBe(expected);
    });

    // 【補足】拒否例: URL でない、DashScope 以外のホスト、平文 http/ws、クエリや user:pass に資格情報を含むもの。
    it.each([
      'not a url',
      'wss://example.com/api-ws/v1/realtime',
      'https://example.com/compatible-mode/v1',
      'http://dashscope.aliyuncs.com/compatible-mode/v1',
      'ws://dashscope.aliyuncs.com/api-ws/v1/realtime',
      'https://dashscope.aliyuncs.com/compatible-mode/v1?api_key=secret',
      'https://user:pass@dashscope.aliyuncs.com/compatible-mode/v1',
    ])('refuses %s', (input) => {
      expect(() => normalizeLiveRealtimeEndpoint(input)).toThrow(
        LiveProviderConfigError,
      );
    });
  });
});
