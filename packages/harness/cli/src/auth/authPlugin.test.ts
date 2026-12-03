/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auth/authPlugin.ts の AuthPlugin（/auth と /logout スラッシュコマンドを提供する
// アプリプラグイン）の単体テスト。Qoder クライアントや設定、UI をフェイク（偽物）に置き換え、
// 「どの認証方式のときに何をサインアウトし、どの設定を消すか」を検証する。
// AuthPlugin は依存注入（createClient / createSubscriptionSession）でテスト用の偽物を受け取れる。
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { QoderClient } from '@qwen-code/core';
import { SettingScope } from '../config/settings.js';
import type { CommandContext } from '../ui/commands/types.js';
import { AuthPlugin } from './authPlugin.js';

// 【補足】/auth が呼ぶ ui/auth/authFlow.ts の requestAuthGate() をスパイに差し替える。
// 本物は TUI の認証ダイアログを開くため、テストでは「呼ばれたか・引数は何か」だけを見る。
const requestAuthGate = vi.hoisted(() => vi.fn());

vi.mock('../ui/auth/authFlow.js', () => ({ requestAuthGate }));

// 【補足】QoderClient の偽物を作る。api.auth 配下の各メソッドはスパイで、
// getStatus / startDeviceLogin の結果は overrides で差し替えられる（既定は未ログイン 'missing'）。
// `Awaited<ReturnType<...>>` は「その関数が返す Promise の中身の型」を取り出す型演算。
function fakeClient(overrides: {
  status?: Awaited<ReturnType<QoderClient['api']['auth']['getStatus']>>;
  login?: Awaited<
    ReturnType<QoderClient['api']['auth']['startDeviceLogin']>['completion']
  >;
} = {}): QoderClient {
  const account = {
    region: 'global' as const,
    userId: 'user-1',
    userName: 'Ada',
    email: 'ada@example.com',
    expiresAt: Date.now() + 3_600_000,
  };
  return {
    api: {
      auth: {
        getStatus: vi.fn(async () => overrides.status ?? { state: 'missing' }),
        ensureAccessToken: vi.fn(async () => ({ accessToken: 'token', account })),
        refresh: vi.fn(async () => account),
        listAccounts: vi.fn(async () => ({})),
        logout: vi.fn(async () => {}),
        startDeviceLogin: vi.fn(() => ({
          region: 'global' as const,
          authUrl: 'https://qoder.test/device',
          expiresAt: Date.now() + 60_000,
          cancel: vi.fn(),
          completion: Promise.resolve(
            overrides.login ?? { region: 'global' as const, account },
          ),
        })),
      },
    },
  } as unknown as QoderClient;
}

// 【補足】スラッシュコマンドのアクションに渡す CommandContext の最小フェイク（設定サービス・Config・UI の addItem だけ）。
function createContext(settings = createSettings()) {
  return {
    services: {
      settings,
      agentContext: {
        config: { isBrowserLaunchSuppressed: () => false },
      },
    },
    ui: { addItem: vi.fn() },
  } as unknown as CommandContext;
}

// 【補足】設定サービスのフェイク。merged は全スコープを統合した設定値、setValue は書き込みの記録用スパイ。
function createSettings(
  overrides: {
    auth?: Record<string, unknown>;
    model?: Record<string, unknown>;
  } = {},
) {
  return {
    merged: {
      security: { auth: overrides.auth ?? {} },
      ...(overrides.model ? { model: overrides.model } : {}),
    },
    setValue: vi.fn(() => true),
  };
}

describe('Qoder auth plugin', () => {
  beforeEach(() => {
    requestAuthGate.mockClear();
  });

  // 【補足】/auth は認証ダイアログを開く要求（requestAuthGate('login')）を出すだけで、別名 /connect・/login も持つ。
  it('opens the connect-provider flow from /auth', async () => {
    const context = createContext();
    const command = new AuthPlugin()
      .getSlashCommands?.()
      .find((entry) => entry.name === 'auth')!;

    await command.action?.(context, '');

    expect(requestAuthGate).toHaveBeenCalledWith('login');
    expect(command.altNames).toEqual(
      expect.arrayContaining(['connect', 'login']),
    );
  });

  // 【補足】Qoder OAuth でログイン中なら、全リージョン（QODER_ACCOUNT_REGIONS: 2 つ）それぞれで logout し、
  // ユーザー設定の security.auth.selectedType を消去（undefined を設定）する。
  it('logs out both regions and clears the selected auth type', async () => {
    const client = fakeClient();
    const context = createContext(
      createSettings({ auth: { selectedType: 'qoder-oauth' } }),
    );
    const command = new AuthPlugin({
      createClient: () => client,
    })
      .getSlashCommands?.()
      .find((entry) => entry.name === 'logout')!;

    await command.action?.(context, '');

    expect(client.api.auth.logout).toHaveBeenCalledTimes(2);
    expect(context.services.settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'security.auth.selectedType',
      undefined,
    );
  });

  // 【補足】サインアウト後に、現在選択中のモデルが利用可能なモデル一覧に無くなった場合、
  // 「サインアウト後は使えない」旨と /model での選び直しを案内するメッセージを UI に出すことを確認する。
  // Config の getModel / getModelProviderManager を後から生やして、一覧に今のモデルが無い状況を作っている。
  it('guides to /model when the signed-out model is no longer listed', async () => {
    const client = fakeClient();
    const settings = createSettings({
      auth: { selectedType: 'qoder-oauth' },
      model: { name: 'qmodel_38max_prime' },
    });
    const context = createContext(settings);
    const config = context.services.agentContext!.config as unknown as {
      isBrowserLaunchSuppressed: () => boolean;
      getModel?: () => string;
      getModelProviderManager?: () => {
        listModels: () => Promise<Array<{ key: string; source: string }>>;
      };
    };
    config.getModel = () => 'qmodel_38max_prime';
    config.getModelProviderManager = () => ({
      listModels: async () => [{ key: 'token-plan/glm-5.3', source: 'token-plan' }],
    });
    const command = new AuthPlugin({ createClient: () => client })
      .getSlashCommands?.()
      .find((entry) => entry.name === 'logout')!;

    await command.action?.(context, '');

    const items = vi
      .mocked(context.ui.addItem)
      .mock.calls.map(([item]) => JSON.stringify(item));
    expect(
      items.some((item) =>
        item.includes('no longer available after signing out'),
      ),
    ).toBe(true);
  });

  // 【補足】API キー接続（selectedType: 'openai'）ではサインアウト対象が無いため、logout も設定消去もせず、案内メッセージだけを出す。
  it('leaves API-key connections untouched by /logout', async () => {
    const client = fakeClient();
    const settings = createSettings({ auth: { selectedType: 'openai' } });
    const context = createContext(settings);
    const command = new AuthPlugin({ createClient: () => client })
      .getSlashCommands?.()
      .find((entry) => entry.name === 'logout')!;

    await command.action?.(context, '');

    expect(client.api.auth.logout).not.toHaveBeenCalled();
    expect(settings.setValue).not.toHaveBeenCalledWith(
      SettingScope.User,
      'security.auth.selectedType',
      undefined,
    );
    expect(context.ui.addItem).toHaveBeenCalled();
  });

  // 【補足】Qwen サブスクリプションでログイン中なら、サブスクリプションセッションの signOut を 1 回呼び、
  // 設定の providers['qwen-subscription'] エントリを消去する。一方、model.name は消さない
  // （ユーザーのモデル選択は残し、必要なら上のテストのように案内する）。
  it('signs out the Qwen account and removes its provider entry', async () => {
    const client = fakeClient();
    const settings = createSettings({
      auth: { selectedType: 'qwen-subscription' },
      model: { name: 'qwen-subscription/qwen3.8-max' },
    });
    const context = createContext(settings);
    const signOut = vi.fn(async () => {});
    const command = new AuthPlugin({
      createClient: () => client,
      createSubscriptionSession: () => ({
        signOut,
      }),
    })
      .getSlashCommands?.()
      .find((entry) => entry.name === 'logout')!;

    await command.action?.(context, '');

    expect(signOut).toHaveBeenCalledTimes(1);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      ['providers', 'qwen-subscription'],
      undefined,
    );
    expect(settings.setValue).not.toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      undefined,
    );
    expect(context.ui.addItem).toHaveBeenCalled();
  });

  // 【補足】/upgrade は CLI の AuthPlugin では提供しない（主名にも別名にも無い）ことを確認する。
  it('does not register /upgrade in the CLI auth plugin', () => {
    const commands = new AuthPlugin().getSlashCommands();

    expect(
      commands.some(
        (command) =>
          command.name === 'upgrade' || command.altNames?.includes('upgrade'),
      ),
    ).toBe(false);
  });

});
