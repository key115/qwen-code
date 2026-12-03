/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_CONFIG_DIR_NAME, ENV_CONFIG_DIR } from "./brand.js";

// 【補足】このファイルの役割: 設定ディレクトリ名（ユーザー用 ~/.qwen、プロジェクト用 .qwen など）が
// ブランド（製品）ごとの既定値と環境変数からどう決まるかを検証するテスト。
// 対象は utils/paths.ts の CONFIG_DIR / GLOBAL_CONFIG_DIR 定数と、それを使う
// config/settingsPathDetector.ts の isSettingsPath()、cron/cron-tasks.ts の getCronFilePath()。
// 優先順位: 環境変数 *_CONFIG_DIR_NAME ＞ ブランド既定値（BRAND_*_CONFIG_DIR_NAME）＞ '.qwen'。

import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】CONFIG_DIR などはモジュール読み込み時に一度だけ環境変数から計算される定数。
// そのため各テストの前に vi.resetModules() でモジュールキャッシュを捨て、テスト内で
// `await import(...)`（動的 import）し直すことで、stubEnv した環境変数を反映させる。
// vi.stubEnv(name, undefined) は「その環境変数を未設定にする」意味で、開発者の環境変数の影響を排除する。
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('BRAND_ENV_PREFIX', undefined);
  vi.stubEnv('BRAND_USER_CONFIG_DIR_NAME', undefined);
  vi.stubEnv('BRAND_PROJECT_CONFIG_DIR_NAME', undefined);
  for (const name of [
    'QWEN_CONFIG_DIR_NAME',
    'QWEN_CONFIG_DIR',
    ENV_CONFIG_DIR_NAME,
    'QODERCN_CONFIG_DIR_NAME',
    ENV_CONFIG_DIR,
    'QODERCN_CONFIG_DIR',
  ]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('QODERCLI_SITE', 'global');
});

describe('brand config directory defaults', () => {
  // 【補足】サイト（QODERCLI_SITE: global/cn）に関係なく、何も設定しなければ '.qwen' になることを確認。
  it.each(['global', 'cn'])(
    'defaults to .qwen without initialization (%s)',
    async (site) => {
      vi.stubEnv('QODERCLI_SITE', site);
      const paths = await import('../utils/paths.js');
      expect(paths.CONFIG_DIR).toBe('.qwen');
      expect(paths.GLOBAL_CONFIG_DIR).toBe('.qwen');
    },
  );

  // 【補足】ブランド既定値を変えると、定数だけでなくそれを使う側（設定ファイル判定・cron ファイルパス）も
  // 追従することを確認する。旧名 '.qwen' 側の settings.json は設定ファイルと判定されなくなる。
  it('uses the brand defaults in path constants and their consumers', async () => {
    vi.stubEnv('BRAND_USER_CONFIG_DIR_NAME', '.product-cn');
    vi.stubEnv('BRAND_PROJECT_CONFIG_DIR_NAME', '.product');
    const paths = await import('../utils/paths.js');
    const { isSettingsPath } = await import('./settingsPathDetector.js');
    const { getCronFilePath } = await import('../cron/cron-tasks.js');
    expect(paths.GLOBAL_CONFIG_DIR).toBe('.product-cn');
    expect(paths.CONFIG_DIR).toBe('.product');
    expect(
      isSettingsPath(path.resolve('workspace', '.product', 'settings.json')),
    ).toBe(true);
    expect(
      isSettingsPath(path.resolve('workspace', '.qwen', 'settings.json')),
    ).toBe(false);
    expect(getCronFilePath('workspace')).toBe(
      path.join('workspace', '.product', 'scheduled_tasks.json'),
    );
  });

  // 【補足】ユーザーが環境変数でディレクトリ名を指定した場合はブランド既定値より優先されること、
  // かつ非 ASCII や空白を含む名前もそのまま使えることを確認する。
  it('keeps environment directory names above the brand defaults', async () => {
    vi.stubEnv('BRAND_USER_CONFIG_DIR_NAME', '.product-cn');
    vi.stubEnv('BRAND_PROJECT_CONFIG_DIR_NAME', '.product');
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', '中文 config');
    const paths = await import('../utils/paths.js');
    expect(paths.GLOBAL_CONFIG_DIR).toBe('中文 config');
    expect(paths.CONFIG_DIR).toBe('中文 config');
  });
});
