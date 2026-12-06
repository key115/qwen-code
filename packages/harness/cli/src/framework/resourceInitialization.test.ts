/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '@qwen-code/resource';
import type { SettingsService } from '@qwen-code/resource';
import {
  AuthType as CoreAuthType,
  QODER_ENV_ACCOUNT_REGION,
  setDefaultAuthType,
  type ModelTransportManager,
} from '@qwen-code/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPublicProviders } from './resourceInitialization.js';
import {
  createQoderProviders,
  isQoderAccountConfigured,
} from '../auth/qoderProviders.js';

// 【補足】このファイルの役割: ./resourceInitialization.ts の createPublicProviders() のテスト。
// この関数はモデルプロバイダー（LLM の提供元。/model で選べるモデル一覧の供給源）の一覧を組み立て、
// 各 Framework（tuiAppFramework.ts・headlessAppFramework.ts など）の createModelProviders() から呼ばれる。
// ここで検証するのは「Qoder プロバイダーを追加するか」の判定:
// - 選択中の認証タイプが qoder-oauth なら追加
// - 未選択なら製品の既定認証タイプ（setDefaultAuthType で設定）に従う
// - 既定が qoder-oauth で、Qoder アカウントが既に設定済みなら他の認証タイプでも追加
// - リージョンは保存値より環境変数 QWEN_QODER_REGION が優先
// qoderProviders.js をモックし、プロバイダーが「生成されたか」と「渡された引数」だけを観測する。
vi.mock('../auth/qoderProviders.js', () => ({
  createQoderProviders: vi.fn(() => [{ providerId: 'qoder' }]),
  isQoderAccountConfigured: vi.fn(() => false),
  resolveConfiguredQoderRegion: vi.fn(() => 'global'),
}));

// 【補足】ユーザー設定ファイルは空（read が undefined）とみなすスタブ。カスタムプロバイダーは作られない。
const settings = {
  peekUserSettingsSource: () => ({ read: () => undefined }),
} as unknown as SettingsService;
const transports = {} as ModelTransportManager;

describe('createPublicProviders', () => {
  // 【補足】既定認証タイプはプロセス全体のグローバル状態なので、各テストの前後で
  // QODER_BROWSER に戻し、テスト間で値が漏れないようにする。
  beforeEach(() => {
    vi.mocked(createQoderProviders).mockClear();
    vi.mocked(isQoderAccountConfigured).mockReset().mockReturnValue(false);
    setDefaultAuthType(CoreAuthType.QODER_BROWSER);
  });

  afterEach(() => {
    setDefaultAuthType(CoreAuthType.QODER_BROWSER);
  });

  it('adds the Qoder OAuth provider only for qoder-oauth', () => {
    const providers = createPublicProviders(
      settings,
      transports,
      AuthType.QODER_OAUTH,
    );

    expect(createQoderProviders).toHaveBeenCalledTimes(1);
    expect(providers.map((provider) => provider.providerId)).toContain('qoder');
  });

  // 【補足】同じ Qoder でもブラウザー認証（QODER_BROWSER）では OAuth プロバイダーを作らない。
  it('does not construct the Qoder OAuth provider for other Qoder auth types', () => {
    const providers = createPublicProviders(
      settings,
      transports,
      AuthType.QODER_BROWSER,
    );

    expect(createQoderProviders).not.toHaveBeenCalled();
    expect(providers.map((provider) => provider.providerId)).not.toContain(
      'qoder',
    );
  });

  // 【補足】認証タイプ未指定時は製品の既定値で判定する（次のテストは既定が QODER_BROWSER の場合）。
  it('follows the product default when no type is selected', () => {
    setDefaultAuthType(CoreAuthType.QODER_OAUTH);

    const providers = createPublicProviders(settings, transports);

    expect(createQoderProviders).toHaveBeenCalledTimes(1);
    expect(providers.map((provider) => provider.providerId)).toContain('qoder');
  });

  it('keeps the built-in default when no type is selected', () => {
    createPublicProviders(settings, transports);

    expect(createQoderProviders).not.toHaveBeenCalled();
  });

  // 【補足】OpenAI 互換を選んでいても、既にログイン済みの Qoder アカウントがあれば
  // そのモデルを /model に出し続けるためにプロバイダーを追加する。
  it('adds the Qoder provider for an existing account under another auth type', () => {
    setDefaultAuthType(CoreAuthType.QODER_OAUTH);
    vi.mocked(isQoderAccountConfigured).mockReturnValue(true);

    const providers = createPublicProviders(
      settings,
      transports,
      AuthType.USE_OPENAI,
    );

    expect(createQoderProviders).toHaveBeenCalledTimes(1);
    expect(providers.map((provider) => provider.providerId)).toContain('qoder');
  });

  it('passes the saved qoder region to provider composition', () => {
    setDefaultAuthType(CoreAuthType.QODER_OAUTH);

    createPublicProviders(settings, transports, undefined, 'cn');

    expect(createQoderProviders).toHaveBeenCalledWith(
      settings,
      transports,
      'cn',
    );
  });

  // 【補足】vi.stubEnv で環境変数を一時的に設定し、finally の unstubAllEnvs で必ず元に戻す。
  it('lets QWEN_QODER_REGION override the saved region', () => {
    setDefaultAuthType(CoreAuthType.QODER_OAUTH);
    vi.stubEnv(QODER_ENV_ACCOUNT_REGION, 'global');

    try {
      createPublicProviders(settings, transports, undefined, 'cn');

      expect(createQoderProviders).toHaveBeenCalledWith(
        settings,
        transports,
        'global',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】既存アカウントによる追加は「製品の既定が qoder-oauth」の場合に限られる。
  it('ignores existing accounts when the default is not qoder-oauth', () => {
    vi.mocked(isQoderAccountConfigured).mockReturnValue(true);

    const providers = createPublicProviders(
      settings,
      transports,
      AuthType.USE_OPENAI,
    );

    expect(createQoderProviders).not.toHaveBeenCalled();
    expect(providers.map((provider) => provider.providerId)).not.toContain(
      'qoder',
    );
  });
});
