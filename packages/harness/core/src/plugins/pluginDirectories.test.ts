/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginDirectories.ts の getPluginsDirectory()（プラグインの保存先
// ディレクトリ）が、ブランド（製品）ごとの環境変数で正しく切り替わるかを確認するテスト。
// 環境変数名は BRAND_ENV_PREFIX（既定 'QWEN_'）を接頭辞にして組み立てられるため、ここでは
// 'EXAMPLE_' に差し替えて EXAMPLE_CONFIG_DIR_NAME などを使う。
// 【補足】環境変数はモジュール読み込み時に評価される値があるため、各テストで vi.resetModules() の後に
// `await import(...)`（動的 import）でモジュールを読み直している。Java でいうとクラスを再ロードして
// static 初期化をやり直すイメージ。

import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('plugin directories with a configured directory name', () => {
  beforeEach(() => {
    vi.stubEnv('BRAND_ENV_PREFIX', 'EXAMPLE_');
  });

  // 【補足】vi.stubEnv で差し替えた環境変数を元に戻し、モジュールキャッシュも破棄して次のテストに影響させない。
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】CONFIG_DIR（設定ルートの完全上書き）が無い場合、<CLI_HOME>/<CONFIG_DIR_NAME>/plugins になる。
  // ディレクトリ名（既定なら .qwen 相当）が CONFIG_DIR_NAME で 'abc' に変わることを確認する。
  it('uses the selected default user config directory', async () => {

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', undefined);
    vi.stubEnv('EXAMPLE_CLI_HOME', '/tmp/test-plugin-home');
    vi.stubEnv('EXAMPLE_PLUGIN_CACHE_DIR', undefined);
    vi.resetModules();

    const { getPluginsDirectory } = await import('./pluginDirectories.js');

    expect(getPluginsDirectory()).toBe(
      path.join('/tmp/test-plugin-home', 'abc', 'plugins'),
    );
  });

  // 【補足】CONFIG_DIR が指定されていれば、それを設定ルートとしてそのまま使い <CONFIG_DIR>/plugins になる。
  // CONFIG_DIR_NAME（'abc'）はこの場合パスに付け足されない（上書き値を尊重する）。
  it('preserves the complete user config root override', async () => {

    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', '/tmp/test-full-root');
    vi.stubEnv('EXAMPLE_PLUGIN_CACHE_DIR', undefined);
    vi.resetModules();

    const { getPluginsDirectory } = await import('./pluginDirectories.js');

    expect(getPluginsDirectory()).toBe(
      path.join('/tmp/test-full-root', 'plugins'),
    );
  });
});
