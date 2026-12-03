/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ブランドの接頭辞（./brand.ts）が、実際に変数名を使う各処理まで一貫して届いているかを確かめる結合テスト。
// 対象は、プラグイン設定内の ${<接頭辞>PLUGIN_ROOT} の置換（plugins/configuration/pluginOptionsStorage.ts）、
// スキル本文の ${<接頭辞>SKILL_DIR} 等の置換（utils/argumentSubstitution.ts）、MCP サーバー起動時にプラグインへ渡す環境変数
// （mcp/connector/transport/support.ts）、フック実行時の環境変数（hooks/hookRunner.ts）。
// 「名前の定義」と「名前の利用」がずれて、ブランドを変えたときに変数が展開されなくなる不具合を防ぐのが目的。
import { afterEach, expect, it, vi } from 'vitest';
import type { Config } from './config.js';

// 【補足】プラグインのデータディレクトリだけは固定値 '/data/demo' を返すよう差し替える（他の関数は本物を使う）。
// importOriginal で元のモジュールを読み込み、スプレッド構文で中身を展開してから 1 関数だけ上書きする部分モックの書き方。
vi.mock('../plugins/pluginDirectories.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../plugins/pluginDirectories.js')>()),
  getPluginDataDir: () => '/data/demo',
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// 【補足】[製品名, サイト, サイト接頭辞, 固定接頭辞] の組み合わせごとに検証する。処理の流れ:
// 1. 環境変数で接頭辞を設定し、モジュールを読み直す（ブランド定数は読み込み時に確定するため）
// 2. 各種変数名が固定接頭辞 + 名前になっていることを確認
// 3. プラグイン変数・スキル変数の置換、プラグイン用環境変数、フック用環境変数（PROJECT_DIR）が新しい名前で動くことを確認
// 4. 別ブランドの変数名（QWEN_ と EXAMPLE_ の入れ替え）は置換されずにそのまま残ることを確認
// variable() は '${' + 名前 + '}' という置換用プレースホルダーの文字列を作るヘルパー（テンプレートリテラルとの混同を避けるため文字列連結にしている）。
it.each([
  ['Qwen', 'global', 'QWEN_', 'QWEN_'],
  ['Example', 'global', 'EXAMPLE_', 'EXAMPLE_'],
  ['ExampleCN', 'cn', 'EXAMPLE_CN_', 'EXAMPLE_'],
])(
  'uses %s protocol names for substitution and subprocess environments',
  async (_product, _site, sitePrefix, prefix) => {

    vi.stubEnv('BRAND_ENV_PREFIX', sitePrefix);
    vi.stubEnv('BRAND_FIXED_ENV_PREFIX', prefix);
    vi.resetModules();
    const brand = await import('./brand.js');
    const { substitutePluginVariables } = await import(
      '../plugins/configuration/pluginOptionsStorage.js'
    );
    const { substituteSkillBody } = await import(
      '../utils/argumentSubstitution.js'
    );
    const { getPluginEnvironment } = await import(
      '../mcp/connector/transport/support.js'
    );
    const { HookRunner } = await import('../hooks/hookRunner.js');
    const variable = (suffix: string) => '${' + prefix + suffix + '}';

    expect([
      brand.ENV_PROJECT_DIR,
      brand.ENV_PLUGIN_ROOT,
      brand.ENV_PLUGIN_DATA,
      brand.ENV_SKILL_DIR,
      brand.ENV_SKILL_SESSION_ID,
      brand.ENV_SKILL_CONFIG_DIR,
      brand.ENV_SKILL_USER_CONFIG_DIR,
    ]).toEqual(
      [
        'PROJECT_DIR',
        'PLUGIN_ROOT',
        'PLUGIN_DATA',
        'SKILL_DIR',
        'SESSION_ID',
        'CONFIG_DIR',
        'USER_CONFIG_DIR',
      ].map((name) => prefix + name),
    );
    expect(
      substitutePluginVariables(
        variable('PLUGIN_ROOT') + ' ' + variable('PLUGIN_DATA'),
        { path: '/plugins/demo', pluginId: 'demo' },
      ),
    ).toBe('/plugins/demo /data/demo');
    expect(
      substituteSkillBody(
        { body: variable('SKILL_DIR') + '/script ' + variable('SESSION_ID') },
        { skillDir: '/skills/demo', sessionId: 'session-demo' },
      ),
    ).toBe('/skills/demo/script session-demo');
    const env = getPluginEnvironment({
      name: 'demo',
      id: 'demo',
      path: '/plugins/demo',
    });
    expect(env[brand.ENV_PLUGIN_ROOT]).toBe('/plugins/demo');
    expect(env[brand.ENV_PLUGIN_DATA]).toBe('/data/demo');
    // 【補足】HookRunner の protected メソッド prepareEnv() を呼ぶため、テスト用のサブクラス ProbeRunner を作って公開している。
    // `as Config` は必要最小限のフィールドだけ持つオブジェクトを Config 型として扱わせる型アサーション。
    class ProbeRunner extends HookRunner {
      readEnvironment() {
        return this.prepareEnv('/project/demo');
      }
    }
    const runner = new ProbeRunner({
      sanitizationConfig: { enableEnvironmentVariableRedaction: false },
    } as Config);
    expect((await runner.readEnvironment())[brand.ENV_PROJECT_DIR]).toBe(
      '/project/demo',
    );

    const other =
      prefix === 'QWEN_' ? '${EXAMPLE_PLUGIN_ROOT}' : '${QWEN_PLUGIN_ROOT}';
    expect(substitutePluginVariables(other, { path: '/plugins/demo' })).toBe(
      other,
    );
  },
);
