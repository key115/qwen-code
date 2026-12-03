/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ブランド関連の定数・関数（./brand.ts）のうち、主に「クライアントのメタデータ」と環境変数名の契約を検証するテスト。
// - getClientMetadata(): API リクエストに付けるクライアント識別情報（client_type / business_product / business_type / scene）
// - configureBusinessProduct() / configureBusinessVersion(): 製品層（ホストアプリ）がプロセス内で 1 度だけ設定する値（再設定は同値なら無視、異なれば例外）
// - positiveIntegerFromEnv(): 環境変数から正の整数を安全に読むユーティリティ
// - サイト（global / cn）ごとの環境変数名や、HOME 上書き用環境変数の扱い
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  BRAND_ENV_PREFIX,
  BRAND_FIXED_ENV_PREFIX,
  DEFAULT_BUSINESS_PRODUCT,
  DEFAULT_BUSINESS_TYPE,
  DEFAULT_CLIENT_TYPE,
  DEFAULT_SCENE,
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_BUSINESS_PRODUCT,
  ENV_BUSINESS_SUB_TASK,
  ENV_BUSINESS_TYPE,
  ENV_CLIENT_TYPE,
  ENV_JB_IDE,
  ENV_SCENE,
  getClientMetadata,
  positiveIntegerFromEnv,
} from './brand.js';

// 【補足】サイトに応じた接頭辞（global: EXAMPLE_ / cn: EXAMPLE_CN_、固定接頭辞は EXAMPLE_）を設定して brand.js を読み直すヘルパー。
// ブランド定数はモジュール読み込み時に確定するため、vi.resetModules() でキャッシュを捨ててから import する必要がある。
async function importBrandForSite(site: 'global' | 'cn') {
  vi.resetModules();

  vi.stubEnv('BRAND_ENV_PREFIX', site === 'cn' ? 'EXAMPLE_CN_' : 'EXAMPLE_');
  vi.stubEnv('BRAND_FIXED_ENV_PREFIX', 'EXAMPLE_');
  return import('./brand.js');
}

describe('business product configuration', () => {
  afterEach(() => {
    vi.resetModules();
  });

  // 【補足】テスト名の訳: 「%s でプロトコル（ホスト）から設定された product は環境変数より優先され、変更できない」。
  // 1. 最初は環境変数の値（legacy-product）が使われる
  // 2. configureBusinessProduct('app') で設定すると環境変数より優先される（同じ値の再設定は問題なし）
  // 3. 別の値で再設定しようとすると例外（'cannot be changed'）
  // process.env を直接書き換えるので、finally で元の値に戻している。
  it.each(['global', 'cn'] as const)(
    '协议 product 在 %s 优先于环境变量且不可变',
    async (site) => {
      const brand = await importBrandForSite(site);
      const previous = process.env[brand.ENV_BUSINESS_PRODUCT];
      try {
        process.env[brand.ENV_BUSINESS_PRODUCT] = 'legacy-product';
        expect(brand.getClientMetadata().business_product).toBe(
          'legacy-product',
        );
        brand.configureBusinessProduct('app');
        brand.configureBusinessProduct('app');
        expect(brand.getClientMetadata().business_product).toBe('app');
        expect(() => brand.configureBusinessProduct('other')).toThrow(
          'cannot be changed',
        );
      } finally {
        if (previous === undefined)
          delete process.env[brand.ENV_BUSINESS_PRODUCT];
        else process.env[brand.ENV_BUSINESS_PRODUCT] = previous;
      }
    },
  );
});

describe('business version configuration', () => {
  afterEach(() => vi.resetModules());

  // 【補足】テスト名の訳: 「未設定のときはホストのバージョンを提供しない」（undefined を返す）。
  it('未配置时不提供宿主版本', async () => {
    vi.resetModules();
    const brand = await import('./brand.js');
    expect(brand.getConfiguredBusinessVersion()).toBeUndefined();
  });

  // 【補足】テスト名の訳: 「同じ値の重複設定は冪等で、衝突する設定は既に設定済みのバージョンを書き換えない」。
  // 異なる値では code: 'BUSINESS_VERSION_CONFLICT' 付きのエラーになり、getClientMetadata() の内容も変わらないことを確認する。
  it('重复配置同值幂等，冲突不改写已配置版本', async () => {
    vi.resetModules();
    const brand = await import('./brand.js');
    const metadata = brand.getClientMetadata();
    brand.configureBusinessVersion('9.8.7-beta.1+build.42');
    brand.configureBusinessVersion('9.8.7-beta.1+build.42');
    expect(brand.getConfiguredBusinessVersion()).toBe('9.8.7-beta.1+build.42');
    expect(() => brand.configureBusinessVersion('other')).toThrow(
      expect.objectContaining({ code: 'BUSINESS_VERSION_CONFLICT' }),
    );
    expect(brand.getConfiguredBusinessVersion()).toBe('9.8.7-beta.1+build.42');
    expect(brand.getClientMetadata()).toEqual(metadata);
  });
});

describe('positiveIntegerFromEnv', () => {
  // 【補足】positiveIntegerFromEnv(name, fallback): 環境変数が正の整数ならそれを返し、そうでなければ既定値を返す。
  const name = 'TEST_POSITIVE_INTEGER';
  afterEach(() => vi.unstubAllEnvs());

  it('returns a configured positive integer', () => {
    vi.stubEnv(name, '7');
    expect(positiveIntegerFromEnv(name, 50)).toBe(7);
  });

  // 【補足】未設定・空・0・負数・小数・数字以外を含む文字列・安全な整数の範囲（Number.MAX_SAFE_INTEGER）を超える値は、すべて既定値 50 になる。
  it.each([undefined, '', '0', '-1', '1.5', '50junk', '9007199254740992'])(
    'falls back for %j',
    (value) => {
      vi.stubEnv(name, value);
      expect(positiveIntegerFromEnv(name, 50)).toBe(50);
    },
  );
});

describe('getClientMetadata', () => {
  // 【補足】このブロックは process.env を直接書き換えるので、元の値を保存しておき afterEach で復元（元が無ければ削除）する。
  const originalEnv = {
    ENV_CLIENT_TYPE: process.env[ENV_CLIENT_TYPE],
    ENV_BUSINESS_PRODUCT: process.env[ENV_BUSINESS_PRODUCT],
    ENV_BUSINESS_TYPE: process.env[ENV_BUSINESS_TYPE],
    ENV_SCENE: process.env[ENV_SCENE],
  };

  afterEach(() => {
    for (const [key, value] of [
      [ENV_CLIENT_TYPE, originalEnv.ENV_CLIENT_TYPE],
      [ENV_BUSINESS_PRODUCT, originalEnv.ENV_BUSINESS_PRODUCT],
      [ENV_BUSINESS_TYPE, originalEnv.ENV_BUSINESS_TYPE],
      [ENV_SCENE, originalEnv.ENV_SCENE],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  // 【補足】環境変数がすべて未設定なら、文書化された既定値（DEFAULT_*）が使われることを確認する。
  it('returns the documented defaults when no env vars are set', () => {
    delete process.env[ENV_CLIENT_TYPE];
    delete process.env[ENV_BUSINESS_PRODUCT];
    delete process.env[ENV_BUSINESS_TYPE];
    delete process.env[ENV_SCENE];

    expect(getClientMetadata()).toEqual({
      client_type: DEFAULT_CLIENT_TYPE,
      business_product: DEFAULT_BUSINESS_PRODUCT,
      business_type: DEFAULT_BUSINESS_TYPE,
      scene: DEFAULT_SCENE,
    });
  });

  // 【補足】環境変数が設定されていればその値で上書きされることを確認する。
  it('returns env overrides when set', () => {
    process.env[ENV_CLIENT_TYPE] = '99';
    process.env[ENV_BUSINESS_PRODUCT] = 'work';
    process.env[ENV_BUSINESS_TYPE] = 'chat';
    process.env[ENV_SCENE] = 'assistant';

    expect(getClientMetadata()).toEqual({
      client_type: '99',
      business_product: 'work',
      business_type: 'chat',
      scene: 'assistant',
    });
  });

  // 【補足】フィールドごとに独立して既定値と上書きが選ばれることを確認する（scene だけ上書き）。
  it('uses default for any field whose env var is not set', () => {
    delete process.env[ENV_CLIENT_TYPE];
    delete process.env[ENV_BUSINESS_PRODUCT];
    delete process.env[ENV_BUSINESS_TYPE];
    process.env[ENV_SCENE] = 'assistant';

    expect(getClientMetadata()).toEqual({
      client_type: DEFAULT_CLIENT_TYPE,
      business_product: DEFAULT_BUSINESS_PRODUCT,
      business_type: DEFAULT_BUSINESS_TYPE,
      scene: 'assistant',
    });
  });

  // 【補足】クライアント識別用の環境変数名がブランド接頭辞から作られ、旧 GEMINI_* の別名は使われないことを確認する。
  // BUSINESS_SUB_TASK だけはサイトに依らない固定接頭辞を使う。
  it('uses client identity env var names without GEMINI legacy aliases', () => {
    expect(ENV_CLIENT_TYPE).toBe(`${BRAND_ENV_PREFIX}CLIENT_TYPE`);
    expect(ENV_BUSINESS_PRODUCT).toBe(`${BRAND_ENV_PREFIX}BUSINESS_PRODUCT`);
    expect(ENV_BUSINESS_TYPE).toBe(`${BRAND_ENV_PREFIX}BUSINESS_TYPE`);
    expect(ENV_BUSINESS_SUB_TASK).toBe(
      `${BRAND_FIXED_ENV_PREFIX}BUSINESS_SUB_TASK`,
    );
    expect(ENV_SCENE).toBe(`${BRAND_ENV_PREFIX}SCENE`);
  });

  // 【補足】ホスト連携用の環境変数（AGENT_SDK_ENTRYPOINT）は固定接頭辞、JetBrains IDE 連携の JB_IDE は接頭辞なしであることを確認する。
  it('uses the site-independent namespace for host integration env vars', () => {
    expect(ENV_AGENT_SDK_ENTRYPOINT).toBe(
      `${BRAND_FIXED_ENV_PREFIX}AGENT_SDK_ENTRYPOINT`,
    );
    expect(ENV_JB_IDE).toBe('JB_IDE');
  });
});

describe('config directory environment names', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】設定ディレクトリ名を指定する環境変数名がサイト接頭辞（EXAMPLE_ / EXAMPLE_CN_）に従うことを確認する。
  it.each([
    ['global', 'EXAMPLE_CONFIG_DIR_NAME'],
    ['cn', 'EXAMPLE_CN_CONFIG_DIR_NAME'],
  ] as const)('exports the %s site variable', async (site, expected) => {
    const brand = await importBrandForSite(site);

    expect(brand.ENV_CONFIG_DIR_NAME).toBe(expected);
  });
});

describe('dispatcher brand contracts', () => {
  afterEach(() => {
    vi.resetModules();
  });

  // 【補足】ディスパッチャー（製品層の起動処理【推測】）が依存するブランド契約として、サイトごとの接頭辞が正しくエクスポートされることを確認する。
  it.each([
    ['global', { envPrefix: 'EXAMPLE_' }],
    ['cn', { envPrefix: 'EXAMPLE_CN_' }],
  ] as const)('exports the %s config identity', async (site, expected) => {
    const brand = await importBrandForSite(site);

    expect(brand.BRAND_ENV_PREFIX).toBe(expected.envPrefix);
  });
});

// 【補足】describe.each でサイト（global / cn）ごとに同じテスト群を実行する。
describe.each(['global', 'cn'] as const)('HOME override (%s)', (site) => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】ホームディレクトリの上書きは現在のブランドの環境変数（ENV_CLI_HOME）だけが効き、廃止された別名 GEMINI_CLI_HOME は無視されることを確認する。
  // 中国語などの非 ASCII 文字を含むパス（'中文 home'）も扱えること、キャッシュを _resetConfigHomeDirCache() でリセットしてから再判定していることに注意。
  it('uses only the current brand home override and ignores the removed alias', async () => {
    const brand = await importBrandForSite(site);
    const {
      homedir,
      getConfigHomeDir,
      getUserConfigDisplayPath,
      _resetConfigHomeDirCache,
    } = await import('../utils/paths.js');
    const os = await import('node:os');
    const path = await import('node:path');
    vi.stubEnv(brand.ENV_CLI_HOME, undefined);
    vi.stubEnv(brand.ENV_CONFIG_DIR, undefined);
    vi.stubEnv('GEMINI_CLI_HOME', path.resolve('legacy home'));
    expect(homedir()).toBe(os.homedir());
    expect(getUserConfigDisplayPath()).toMatch(/^~/);
    const home = path.resolve('中文 home');
    vi.stubEnv(brand.ENV_CLI_HOME, home);
    _resetConfigHomeDirCache();
    expect(homedir()).toBe(home);
    expect(getConfigHomeDir()).toContain(home);
    expect(getUserConfigDisplayPath()).toContain(home);
  });
});
