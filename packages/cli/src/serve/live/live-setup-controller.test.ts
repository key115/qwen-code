/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import type { Settings } from '../../config/settings.js';
import { LiveHostCoordinator } from './live-host-coordinator.js';
import { LiveHostInstaller } from './live-host-installer.js';
import { LiveSetupController } from './live-setup-controller.js';
import {
  LIVE_HOST_PROTOCOL_VERSION,
  LIVE_WEB_HOST_BUNDLE_ID,
} from './types.js';

// 【補足】このファイルの役割: Web Shell の Live Voice 設定カード（`GET/POST /live/setup`）の裏側である
// LiveSetupController（./live-setup-controller.ts）を検証するテスト。本番では server.ts で生成される。
// 検証の観点:
// - 有効化時は「キー検証 → 設定保存 → ホットに有効化 → Host（音声入出力を担う常駐アプリ）のインストール開始」の順
// - 検証失敗時は何も保存・有効化しない（設定を壊さない）
// - API キーの値がステータス（レスポンス）に絶対に出ないこと
// - modelProviders の realtimeOnly ルート経由のキー解決と、そのエラー表示
// - ネイティブ Host が使えない環境（macOS 以外など）での挙動
// - 接続先（endpoint）の保存・正規化・検証
// LiveHostInstaller / LiveHostCoordinator は本物を使い、その依存（インストール・起動・検証）だけ vi.fn でモックする。

// 【補足】テスト用の一式（ハーネス）を組み立てる。
// - settings はクロージャ内の変数で、persistSettings モックが書き込み（key: 'experimental.liveVoice.xxx'）を
//   最後のプロパティ名で liveVoice に反映する。value が undefined なら削除（= 設定のクリア）。
//   これで「実際に保存された値」を harness.settings() で確認できる。
// - validateCredential: Realtime プロバイダーへ実際に接続してキーを確かめる処理のモック（既定は成功）
// - setEnabled / getEnabled: 実行中サーバーの Live 有効状態を切り替える（ホット有効化）処理の代役
// - installer: darwin/arm64 として作り、inspectInstalled（インストール済み確認）・installLatest・launch をモック
// - coordinator: プロバイダーの準備状態を enabled に連動させる
// オプションで初期有効状態、保存済みキー/接続先、modelProviders、env、nativeHost の有無を指定できる。

function createHarness(
  options: {
    initiallyEnabled?: boolean;
    apiKey?: string;
    endpoint?: string;
    modelProviders?: Record<string, unknown[]>;
    env?: Record<string, string | undefined>;
    nativeHost?: boolean;
  } = {},
) {
  const initiallyEnabled = options.initiallyEnabled ?? false;
  let settings = {
    experimental: {
      liveVoice: {
        enabled: initiallyEnabled,
        shortcut: 'Command+E',
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      },
    },
    ...(options.modelProviders
      ? { modelProviders: options.modelProviders }
      : {}),
  } as unknown as Settings;
  let enabled = initiallyEnabled;
  const persistSettings = vi.fn(async (writes) => {
    const liveVoice = { ...settings.experimental?.liveVoice };
    for (const write of writes) {
      const property = write.key.split('.').at(-1)!;
      if (write.value === undefined)
        delete (liveVoice as Record<string, unknown>)[property];
      else (liveVoice as Record<string, unknown>)[property] = write.value;
    }
    settings = {
      ...settings,
      experimental: { ...settings.experimental, liveVoice },
    } as Settings;
  });
  const validateCredential = vi.fn(async () => {});
  const setEnabled = vi.fn(async (next: boolean) => {
    enabled = next;
  });
  const installLatest = vi.fn(async () => ({
    version: '0.1.0',
    protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
  }));
  const inspectInstalled = vi.fn(async () => undefined);
  const launch = vi.fn(async () => {});
  const installer = new LiveHostInstaller({
    platform: 'darwin',
    architecture: 'arm64',
    inspectInstalled,
    installLatest,
    launch,
  });
  const coordinator = new LiveHostCoordinator({
    getProviderReadiness: () =>
      enabled ? { state: 'ready' } : { state: 'unavailable' },
  });
  const controller = new LiveSetupController({
    loadSettings: () => settings,
    persistSettings,
    coordinator,
    installer,
    getEnabled: () => enabled,
    setEnabled,
    validateCredential,
    ...(options.env ? { env: options.env } : {}),
    ...(options.nativeHost !== undefined
      ? { nativeHost: options.nativeHost }
      : {}),
  });
  return {
    controller,
    persistSettings,
    validateCredential,
    setEnabled,
    installLatest,
    inspectInstalled,
    launch,
    settings: () => settings,
    coordinator,
  };
}

describe('LiveSetupController', () => {
  // 【補足】状態の取得（GET）だけでは Host のインストールという副作用を起こさないこと。
  // Promise.resolve() を 1 回 await して、裏で非同期に開始される処理があれば走る機会を与えている。
  it('does not install the Host while reading an enabled setup', async () => {
    const harness = createHarness({ initiallyEnabled: true });

    await harness.controller.getStatus();
    await Promise.resolve();

    expect(harness.installLatest).not.toHaveBeenCalled();
  });

  // 【補足】有効化の正常系: キー検証 1 回、保存 1 回、setEnabled(true)、ステータスにキーの値が出ないこと、
  // 設定には保存されていること、そして Host のインストールが（非同期に）始まること。
  // インストールは update() の完了を待たずに裏で走るため、vi.waitFor で呼ばれるまで待つ。
  it('validates, persists, hot-enables, and starts installation', async () => {
    const harness = createHarness();
    const status = await harness.controller.update({
      enabled: true,
      shortcut: 'Command+K',
      apiKey: { operation: 'replace', value: 'realtime-secret' },
    });

    expect(harness.validateCredential).toHaveBeenCalledOnce();
    expect(harness.persistSettings).toHaveBeenCalledOnce();
    expect(harness.setEnabled).toHaveBeenCalledWith(true);
    expect(status).toMatchObject({
      enabled: true,
      keyConfigured: true,
      shortcut: 'Command+K',
    });
    expect(JSON.stringify(status)).not.toContain('realtime-secret');
    expect(harness.settings().experimental?.liveVoice?.apiKey).toBe(
      'realtime-secret',
    );
    await vi.waitFor(() =>
      expect(harness.installLatest).toHaveBeenCalledOnce(),
    );
  });

  // 【補足】キー検証が失敗したら 409 の live_provider_validation_failed を返し、保存も有効化もしないこと。
  it('does not persist or enable when credential validation fails', async () => {
    const harness = createHarness();
    harness.validateCredential.mockRejectedValueOnce(new Error('Invalid key'));

    await expect(
      harness.controller.update({
        enabled: true,
        apiKey: { operation: 'replace', value: 'bad-secret' },
      }),
    ).rejects.toMatchObject({
      code: 'live_provider_validation_failed',
      status: 409,
    });
    expect(harness.persistSettings).not.toHaveBeenCalled();
    expect(harness.setEnabled).not.toHaveBeenCalled();
  });

  // 【補足】キー未設定で有効化しようとしたら 400 の live_api_key_required。検証（外部接続）すら行わない。
  it('requires a dedicated key before enablement', async () => {
    const harness = createHarness();
    await expect(
      harness.controller.update({ enabled: true }),
    ).rejects.toMatchObject({
      code: 'live_api_key_required',
      status: 400,
    });
    expect(harness.validateCredential).not.toHaveBeenCalled();
    expect(harness.persistSettings).not.toHaveBeenCalled();
    expect(harness.setEnabled).not.toHaveBeenCalled();
  });

  // 【補足】Live が無効の間はキーを差し替えても検証接続をせず、保存だけ行うこと（無駄な外部通信を避ける）。
  it('persists a replacement key without opening a provider connection', async () => {
    const harness = createHarness();

    await harness.controller.update({
      apiKey: { operation: 'replace', value: 'realtime-secret' },
    });

    expect(harness.validateCredential).not.toHaveBeenCalled();
    expect(harness.settings().experimental?.liveVoice?.apiKey).toBe(
      'realtime-secret',
    );
  });

  // 【補足】有効中にキーを差し替える場合は保存前に検証し、失敗したら元のキーが残ること
  // （動いている Live を壊れたキーで上書きしない）。
  it('validates a replacement key before changing an enabled setup', async () => {
    const harness = createHarness();
    await harness.controller.update({
      enabled: true,
      apiKey: { operation: 'replace', value: 'realtime-secret' },
    });
    harness.validateCredential.mockRejectedValueOnce(new Error('Invalid key'));

    await expect(
      harness.controller.update({
        apiKey: { operation: 'replace', value: 'bad-secret' },
      }),
    ).rejects.toMatchObject({ code: 'live_provider_validation_failed' });
    expect(harness.settings().experimental?.liveVoice?.apiKey).toBe(
      'realtime-secret',
    );
  });

  // 【補足】無効化は setEnabled(false) するだけで、Host のアンインストールや再インストールはしないこと。
  // キーも保持される（keyConfigured: true のまま）。
  it('hot-disables without uninstalling the Host', async () => {
    const harness = createHarness();
    await harness.controller.update({
      enabled: true,
      apiKey: { operation: 'replace', value: 'realtime-secret' },
    });
    await harness.controller.update({ enabled: false });

    expect(harness.setEnabled).toHaveBeenLastCalledWith(false);
    expect(harness.installLatest).toHaveBeenCalledOnce();
    expect(await harness.controller.getStatus()).toMatchObject({
      enabled: false,
      keyConfigured: true,
    });
  });

  // 【補足】modelProviders の realtimeOnly ルート（baseUrl + envKey でキーと接続先を決める）を使う場合の
  // 設定カードの表示と更新を検証するグループ。
  describe('realtimeOnly routes', () => {
    // 【補足】route は Realtime 専用ルート、chat は同じ環境変数を使う通常のチャット用モデル（選択肢に出てはいけない）。
    const route = {
      id: 'qwen3.5-omni-plus-realtime',
      name: 'Omni Realtime',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      envKey: 'DASHSCOPE_API_KEY',
      realtimeOnly: true,
    };
    const chat = { id: 'qwen3.8-max', envKey: 'DASHSCOPE_API_KEY' };

    // 【補足】モデルの選択肢には realtimeOnly ルートだけが並び、既定の声は Tina、
    // ルートの環境変数にキーがあれば keyConfigured が true になること。
    it('lists only realtime routes as choices and reports the route key', async () => {
      const harness = createHarness({
        modelProviders: { openai: [chat, route] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      const status = await harness.controller.getStatus();
      expect(status.models).toEqual([
        { id: route.id, provider: 'openai', name: 'Omni Realtime' },
      ]);
      expect(status.voice).toBe('Tina');
      // The default model id matches the route, so its envKey decides.
      // 既定のモデル ID がルートと一致するので、キーの有無はそのルートの envKey で決まる。
      expect(status.keyConfigured).toBe(true);
    });

    // 【補足】キーの出どころ（keySource: 'route' なら環境変数、'settings' なら設定ファイル）と
    // 環境変数名（keyEnv）は返すが、値は絶対に返さないこと。ルートが無い場合は settings 扱い。
    it('says where the key comes from, naming the variable but never its value', async () => {
      const routed = createHarness({
        modelProviders: { openai: [route] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      const status = await routed.controller.getStatus();
      expect(status).toMatchObject({
        keySource: 'route',
        keyEnv: 'DASHSCOPE_API_KEY',
      });
      expect(JSON.stringify(status)).not.toContain('env-secret');

      const legacy = createHarness({ modelProviders: { openai: [chat] } });
      const legacyStatus = await legacy.controller.getStatus();
      expect(legacyStatus.keySource).toBe('settings');
      expect(legacyStatus.keyEnv).toBeUndefined();
      expect(legacyStatus.modelError).toBeUndefined();
    });

    // 【補足】同じ ID のルートが 2 プロバイダーにあって曖昧な場合、単に「キーなし」と見せるのではなく
    // modelError で原因（ルートが複数）を示すこと。
    it('reports an unresolvable model instead of only "no key"', async () => {
      const harness = createHarness({
        modelProviders: { openai: [route], 'dashscope-intl': [route] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      const status = await harness.controller.getStatus();
      expect(status.modelError).toMatch(/more than one realtimeOnly route/);
      expect(status.keyConfigured).toBe(false);
      expect(status.keySource).toBe('settings');
    });

    // 【補足】ルートの環境変数が未設定ならキーなし（keyConfigured: false）と報告し、保存済みキーも無いこと。
    it('reports no usable key when the route variable is unset', async () => {
      const harness = createHarness({
        modelProviders: { openai: [route] },
        env: {},
      });
      const status = await harness.controller.getStatus();
      expect(status.keyConfigured).toBe(false);
      // An unset variable is the one cause the card explains on its own
      // ("not set"), so it is not also reported as a route defect.
      // 環境変数が未設定という原因はカード自身が（"not set" として）説明するので、
      // ルートの不備として keyError を重ねて報告しない。
      expect(status.keyError).toBeUndefined();
      expect(status.storedKey).toBe(false);
    });

    // 【補足】ルート定義が不完全（envKey なし）なら、その旨を keyError に出すこと。
    it('reports why a route without envKey cannot produce a credential', async () => {
      const harness = createHarness({
        modelProviders: { openai: [{ id: route.id, realtimeOnly: true }] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      const status = await harness.controller.getStatus();
      expect(status.keyConfigured).toBe(false);
      // No variable to blame: the route itself is incomplete.
      // 責めるべき環境変数は無い。ルート定義そのものが不完全。
      expect(status.keyEnv).toBeUndefined();
      expect(status.keyError).toMatch(/must declare baseUrl and envKey/);
    });

    // 【補足】モデルが曖昧で使えない状態でも、設定ファイルに保存済みのキーがあることは storedKey で示し、
    // ユーザーがそれを消去（clear）できること。消せないと平文の秘密情報が残り続けてしまう。
    it('keeps a stored key reported and revocable while the model is ambiguous', async () => {
      const harness = createHarness({
        apiKey: 'stored-clear-text',
        modelProviders: { openai: [route], 'dashscope-intl': [route] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      const status = await harness.controller.getStatus();
      expect(status.modelError).toMatch(/more than one realtimeOnly route/);
      expect(status.keyConfigured).toBe(false);
      expect(status.storedKey).toBe(true);
      expect(JSON.stringify(status)).not.toContain('stored-clear-text');

      // The unusable model refuses `replace`, but `clear` must keep working.
      // 使えないモデルでは `replace`（差し替え）は拒否されるが、`clear`（消去）は常に動かなければならない。
      await harness.controller.update({ apiKey: { operation: 'clear' } });
      expect((await harness.controller.getStatus()).storedKey).toBe(false);
    });

    // 【補足】ルートのキー（環境変数）が使われている場合でも、使われていない保存済みキーの存在を示し、消去できること。
    it('reports a stored key alongside a route key, still revocable', async () => {
      const harness = createHarness({
        apiKey: 'stored-clear-text',
        modelProviders: { openai: [route] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      const status = await harness.controller.getStatus();
      expect(status.keySource).toBe('route');
      expect(status.keyConfigured).toBe(true);
      expect(status.storedKey).toBe(true);

      await harness.controller.update({ apiKey: { operation: 'clear' } });
      expect((await harness.controller.getStatus()).storedKey).toBe(false);
    });

    // 【補足】ルートがあれば liveVoice.apiKey 無しで有効化でき、ルート由来の接続先とモデルで検証し、
    // 保存されるのは enabled だけであること。
    it('enables through a route without any liveVoice.apiKey', async () => {
      const harness = createHarness({
        modelProviders: { openai: [route] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      await harness.controller.update({ enabled: true });
      expect(harness.validateCredential).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
          realtimeModel: route.id,
        }),
      );
      expect(harness.persistSettings).toHaveBeenCalledWith([
        expect.objectContaining({
          key: 'experimental.liveVoice.enabled',
          value: true,
        }),
      ]);
    });

    // 【補足】モデルがルートに一致しないなら、従来どおり liveVoice.apiKey が必須
    // （チャット用の DASHSCOPE_API_KEY は流用しない）。
    it('still demands liveVoice.apiKey when the model names no route', async () => {
      const harness = createHarness({
        modelProviders: { openai: [chat] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      await expect(
        harness.controller.update({ enabled: true }),
      ).rejects.toMatchObject({ code: 'live_api_key_required' });
    });

    // 【補足】有効中に声やモデルを変える場合は、保存前にプロバイダーで検証すること。
    // 前半: 声 'Ethan' への変更が検証付きで保存される。後半: 検証失敗時は 'Ethan' のまま変わらない。
    it('validates a model or voice change against the provider before saving', async () => {
      const harness = createHarness({
        initiallyEnabled: true,
        modelProviders: { openai: [route] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      await harness.controller.update({ voice: 'Ethan' });
      expect(harness.validateCredential).toHaveBeenCalledWith(
        expect.objectContaining({ voice: 'Ethan' }),
      );
      expect(harness.settings().experimental?.liveVoice).toMatchObject({
        voice: 'Ethan',
      });

      harness.validateCredential.mockRejectedValueOnce(
        new Error('model not found'),
      );
      await expect(
        harness.controller.update({
          model: `openai:${route.id}`,
          voice: 'Nope',
        }),
      ).rejects.toMatchObject({ code: 'live_provider_validation_failed' });
      expect(harness.settings().experimental?.liveVoice).toMatchObject({
        voice: 'Ethan',
      });
    });

    // 【補足】ルートが曖昧で声の変更は 400（invalid_live_model）で拒否されても、
    // ショートカット変更と無効化は検証なしで行えること（壊れた設定から抜け出せるようにするため）。
    it('still turns off and rebinds the shortcut while the route is ambiguous', async () => {
      const harness = createHarness({
        initiallyEnabled: true,
        // Bare default id under two providers: unresolvable.
        // 既定のモデル ID（プロバイダー指定なし）が 2 つのプロバイダーにあるため解決できない。
        modelProviders: { openai: [route], 'dashscope-intl': [route] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });

      await expect(
        harness.controller.update({ voice: 'Ethan' }),
      ).rejects.toMatchObject({ code: 'invalid_live_model', status: 400 });

      await harness.controller.update({ shortcut: 'Command+L' });
      expect(harness.settings().experimental?.liveVoice).toMatchObject({
        shortcut: 'Command+L',
      });
      await harness.controller.update({ enabled: false });
      expect(harness.setEnabled).toHaveBeenLastCalledWith(false);
      expect(harness.settings().experimental?.liveVoice).toMatchObject({
        enabled: false,
      });
      expect(harness.validateCredential).not.toHaveBeenCalled();
    });

    // 【補足】ルート経由でキーを得ている状態で liveVoice.apiKey を保存しようとしたら、
    // そのキーは決して使われないので 400（live_api_key_unused）で拒否すること。
    it('refuses to store a key the selected route would never use', async () => {
      const harness = createHarness({
        initiallyEnabled: true,
        modelProviders: { openai: [route] },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      await expect(
        harness.controller.update({
          apiKey: { operation: 'replace', value: 'unverifiable-secret' },
        }),
      ).rejects.toMatchObject({ code: 'live_api_key_unused', status: 400 });
      // Validating against the route's key would pass and prove nothing.
      // ルートのキーで検証しても成功するだけで、入力されたキーの正しさは何も証明できない。
      expect(harness.validateCredential).not.toHaveBeenCalled();
      expect(harness.persistSettings).not.toHaveBeenCalled();
    });

    // 【補足】ルートの baseUrl が DashScope 以外で資格情報を作れない場合、更新は 400 で拒否し、
    // ステータスの keyError に本当の原因（接続先が不正）を出すこと。
    it('rejects a route that cannot produce a credential', async () => {
      const harness = createHarness({
        initiallyEnabled: true,
        modelProviders: {
          openai: [{ ...route, baseUrl: 'https://gateway.example.com/v1' }],
        },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      await expect(
        harness.controller.update({ voice: 'Ethan' }),
      ).rejects.toMatchObject({ code: 'invalid_live_model', status: 400 });
      expect(harness.validateCredential).not.toHaveBeenCalled();
      expect(harness.persistSettings).not.toHaveBeenCalled();

      // The status names the real cause; blaming the environment variable
      // (which is set) would send the user to the wrong fix.
      // ステータスには本当の原因を示す。（実際には設定済みの）環境変数のせいにすると、
      // ユーザーを間違った修正に向かわせてしまう。
      const status = await harness.controller.getStatus();
      expect(status.keyConfigured).toBe(false);
      expect(status.keyError).toMatch(/supported secure DashScope/);
      expect(JSON.stringify(status)).not.toContain('env-secret');
    });
  });

  // 【補足】ネイティブ Host ではなくブラウザ（Web Shell のタブ）が Host 役を持っている（lease を保持）ときでも、
  // ショートカット変更が保存できること。ブラウザ Host にはネイティブ用の host.set_shortcut を送らない。
  // 手順: 1. Appshot（画面キャプチャ）を ready にする 2. 送信内容を記録するフェイク WebSocket を作る
  // 3. browser Host として接続し host.hello を受信させる 4. ショートカットを更新して結果を確認
  it('saves a shortcut change while a browser Host holds the lease', async () => {
    const harness = createHarness();
    harness.coordinator.setAppshotReadiness({ state: 'ready' });
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN as number,
      bufferedAmount: 0,
      sent: [] as string[],
      send(data: string | Uint8Array) {
        if (typeof data === 'string') this.sent.push(data);
      },
      close() {},
    });
    harness.coordinator.attachBrowserHost(socket as unknown as WebSocket);
    socket.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'host.hello',
          protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
          hostVersion: '0.24.0',
          bundleId: LIVE_WEB_HOST_BUNDLE_ID,
          instanceNonce: 'browser_tab_nonce_0001',
          permissions: { microphone: 'granted' },
          selfChecks: { audioInput: true, audioOutput: true },
        }),
      ),
      false,
    );
    expect(harness.coordinator.getStatus().host).toMatchObject({
      kind: 'browser',
    });

    // Used to surface as a 500: the native shortcut round trip rejected
    // with an error the setup route does not map.
    // 以前は 500 になっていた: ネイティブ Host とのショートカット往復処理が、
    // setup ルートが HTTP ステータスに変換できないエラーで失敗していたため（回帰テスト）。
    const status = await harness.controller.update({ shortcut: 'Alt+Space' });

    expect(status.shortcut).toBe('Alt+Space');
    expect(harness.settings().experimental?.liveVoice).toMatchObject({
      shortcut: 'Alt+Space',
    });
    expect(socket.sent.join('')).not.toContain('host.set_shortcut');
    harness.coordinator.dispose();
  });

  // 【補足】ネイティブ Host が使えない環境（nativeHost: false。例: macOS 以外）での挙動。
  describe('without the native Host', () => {
    // 【補足】有効化してもインストール確認・インストールを行わず、install 状態を
    // 再試行不可（retryable: false）のエラーとして報告すること。
    it('neither probes nor installs, and reports why', async () => {
      const harness = createHarness({ nativeHost: false });
      const status = await harness.controller.update({
        enabled: true,
        apiKey: { operation: 'replace', value: 'realtime-secret' },
      });
      await Promise.resolve();

      expect(status).toMatchObject({
        enabled: true,
        nativeHost: false,
        install: { state: 'error', retryable: false },
      });
      expect(harness.inspectInstalled).not.toHaveBeenCalled();
      expect(harness.installLatest).not.toHaveBeenCalled();
    });

    // 【補足】インストール再試行・Host 起動の操作は 409（live_native_host_unavailable）で拒否されること。
    // `as const` で配列要素をリテラル型にし、harness.controller[method] が型安全に呼べるようにしている。
    it.each(['retryInstall', 'launchHost'] as const)(
      'refuses %s',
      async (method) => {
        const harness = createHarness({
          initiallyEnabled: true,
          apiKey: 'realtime-secret',
          nativeHost: false,
        });
        await expect(harness.controller[method]()).rejects.toMatchObject({
          code: 'live_native_host_unavailable',
          status: 409,
        });
        expect(harness.installLatest).not.toHaveBeenCalled();
        expect(harness.launch).not.toHaveBeenCalled();
      },
    );

    // With no Host to install, "turn Live on first" would send the user to a
    // step that cannot help; the missing Host is reported even while Live is
    // off.
    // インストールできる Host が無いのに「まず Live をオンにして」と案内すると、
    // 役に立たない手順にユーザーを向かわせてしまう。そのため Live がオフでも Host が無いことを先に報告する。
    it.each(['retryInstall', 'launchHost'] as const)(
      'reports the missing Host before the disabled Live for %s',
      async (method) => {
        const harness = createHarness({ nativeHost: false });
        await expect(harness.controller[method]()).rejects.toMatchObject({
          code: 'live_native_host_unavailable',
        });
      },
    );
  });

  // 【補足】接続先（endpoint）設定の表示・保存・検証。ユーザーが入力した https の baseUrl は
  // 入力どおり保存し、接続時に wss の Realtime URL（intlRealtime）へ変換される。
  describe('endpoint', () => {
    const intlBase = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
    const intlRealtime = 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime';

    // 【補足】既定の接続先を使っている間は空文字を返すこと（カード上で「既定」と分かるようにする）。
    it('reports an empty endpoint while the default is in use', async () => {
      const harness = createHarness({ apiKey: 'realtime-secret' });
      const status = await harness.controller.getStatus();
      expect(status.endpoint).toBe('');
      expect(status.endpointError).toBeUndefined();
    });

    // 【補足】保存済みの baseUrl は変換後ではなく入力されたとおりの形で返すこと。
    it('reports a stored base URL as entered', async () => {
      const harness = createHarness({ endpoint: intlBase });
      const status = await harness.controller.getStatus();
      expect(status.endpoint).toBe(intlBase);
      expect(status.endpointError).toBeUndefined();
    });

    // 【補足】保存済みの接続先が不正なら endpointError で知らせ、その文言は設定キー名
    // （experimental.liveVoice...）ではなくカードの項目名（The endpoint ...）で書かれていること。
    it('names a stored endpoint that a call would refuse, by the field', async () => {
      const harness = createHarness({
        endpoint: 'https://example.com/compatible-mode/v1',
      });
      const status = await harness.controller.getStatus();
      expect(status.endpointError).toMatch(/^The endpoint must be a DashScope/);
      expect(status.endpointError).not.toContain('experimental.liveVoice');
    });

    // 【補足】前後の空白は除去して入力どおり保存すること。Live 無効中は検証接続しない。
    it('stores a base URL as entered', async () => {
      const harness = createHarness({ apiKey: 'realtime-secret' });
      const status = await harness.controller.update({
        endpoint:
          '  https://llm-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1 ',
      });

      expect(harness.settings().experimental?.liveVoice?.endpoint).toBe(
        'https://llm-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      );
      expect(status.endpoint).toBe(
        'https://llm-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      );
      // Live is off: nothing to validate until it is turned on.
      // Live がオフなので、オンにするまで検証するものは無い。
      expect(harness.validateCredential).not.toHaveBeenCalled();
    });

    // 【補足】空文字で更新すると設定から endpoint を削除し、既定に戻ること。
    it('restores the default when the endpoint is cleared', async () => {
      const harness = createHarness({ endpoint: intlBase });
      const status = await harness.controller.update({ endpoint: '' });
      expect(
        harness.settings().experimental?.liveVoice?.endpoint,
      ).toBeUndefined();
      expect(status.endpoint).toBe('');
    });

    // 【補足】DashScope 以外のホストは 400（invalid_live_endpoint）で拒否し、何も書き込まないこと。
    it('refuses a host outside the DashScope allow-list without writing', async () => {
      const harness = createHarness({ apiKey: 'realtime-secret' });
      await expect(
        harness.controller.update({
          endpoint: 'https://example.com/compatible-mode/v1',
        }),
      ).rejects.toMatchObject({ code: 'invalid_live_endpoint', status: 400 });
      expect(harness.persistSettings).not.toHaveBeenCalled();
    });

    // 【補足】有効中に接続先とキーを同時に変える場合、新しい組み合わせで 1 回だけ検証し
    // （古いキーで新しい接続先を試すような中途半端な検証をしない）、両方を保存すること。
    it('validates a new endpoint with a new key together while Live is on', async () => {
      const harness = createHarness({
        initiallyEnabled: true,
        apiKey: 'old-secret',
      });
      await harness.controller.update({
        endpoint: intlBase,
        apiKey: { operation: 'replace', value: 'intl-secret' },
      });

      expect(harness.validateCredential).toHaveBeenCalledOnce();
      const [[credential]] = harness.validateCredential.mock
        .calls as unknown as Array<[{ endpoint: string; apiKey: string }]>;
      expect(credential.endpoint).toBe(intlRealtime);
      expect(credential.apiKey).toBe('intl-secret');
      expect(harness.settings().experimental?.liveVoice).toMatchObject({
        endpoint: intlBase,
        apiKey: 'intl-secret',
      });
    });

    // 【補足】wss の Realtime URL と https の baseUrl は正規化すると同じ接続先なので、
    // 表記を変えただけなら再検証しないこと（ただし保存は入力どおりの形で行う）。
    it('does not revalidate when the same endpoint is saved in another form', async () => {
      const harness = createHarness({
        initiallyEnabled: true,
        apiKey: 'intl-secret',
        endpoint: intlRealtime,
      });
      await harness.controller.update({ endpoint: intlBase });
      expect(harness.validateCredential).not.toHaveBeenCalled();
      expect(harness.settings().experimental?.liveVoice?.endpoint).toBe(
        intlBase,
      );
    });

    // 【補足】新しい接続先で検証が失敗したら 409 を返し、保存しない（旧接続先のまま）。
    // 例: 北京リージョンのキーを国際版（intl）の接続先で使うと 401 になる。
    it('keeps the old endpoint when the new one fails validation', async () => {
      const harness = createHarness({
        initiallyEnabled: true,
        apiKey: 'beijing-secret',
      });
      harness.validateCredential.mockRejectedValueOnce(
        new Error('Realtime provider rejected the WebSocket upgrade (401).'),
      );
      await expect(
        harness.controller.update({ endpoint: intlBase }),
      ).rejects.toMatchObject({
        code: 'live_provider_validation_failed',
        status: 409,
      });
      expect(harness.persistSettings).not.toHaveBeenCalled();
    });

    // 【補足】ルート経由のモデルでは接続先はルートの baseUrl で決まるので、それを表示し、
    // liveVoice.endpoint の保存は使われないため 400（live_endpoint_unused）で拒否すること。
    it('reports the route base URL and refuses an endpoint for a routed model', async () => {
      const harness = createHarness({
        modelProviders: {
          openai: [
            {
              id: 'qwen3.5-omni-plus-realtime',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
              realtimeOnly: true,
            },
          ],
        },
        env: { DASHSCOPE_API_KEY: 'env-secret' },
      });
      expect(await harness.controller.getStatus()).toMatchObject({
        keySource: 'route',
        endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      });
      await expect(
        harness.controller.update({ endpoint: intlBase }),
      ).rejects.toMatchObject({ code: 'live_endpoint_unused', status: 400 });
      expect(harness.persistSettings).not.toHaveBeenCalled();
    });
  });
});
