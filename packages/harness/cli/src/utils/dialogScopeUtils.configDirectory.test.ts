/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: dialogScopeUtils.ts の SCOPE_DESCRIPTIONS（設定ダイアログに出す
// 「この設定はどこに保存されるか」の説明文）が、設定ディレクトリを環境変数で変更した場合にも
// 正しいパスを表示するかを検証する。
// SCOPE_DESCRIPTIONS はモジュール読み込み時に一度だけ計算される定数なので、
// 環境変数を差し替えてから vi.resetModules() + 動的 import でモジュールを読み直している。

describe('dialog scope config directory display', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('shows the physical user root and selected project directory', async () => {
    // 【補足】ブランド用の環境変数プレフィックス（BRAND_ENV_PREFIX）を 'EXAMPLE_' にし、
    //   - EXAMPLE_CONFIG_DIR_NAME=abc       → プロジェクト設定のディレクトリ名（./abc/）
    //   - EXAMPLE_CONFIG_DIR=/tmp/full-root → ユーザー設定の実ディレクトリ（絶対パス）
    // を設定した状態で検証する。ユーザー設定は「~/abc」のような推測パスではなく
    // 実際の保存先（/tmp/full-root/settings.json）を表示しなければならない。
    vi.stubEnv('BRAND_ENV_PREFIX', 'EXAMPLE_');
    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', '/tmp/full-root');
    vi.resetModules();

    const { SettingScope } = await import('../config/settings.js');
    const { SCOPE_DESCRIPTIONS } = await import('./dialogScopeUtils.js');

    expect(SCOPE_DESCRIPTIONS[SettingScope.User]).toContain(
      path.join('/tmp/full-root', 'settings.json'),
    );
    expect(SCOPE_DESCRIPTIONS[SettingScope.User]).not.toContain('~/abc');
    expect(SCOPE_DESCRIPTIONS[SettingScope.Project]).toContain(
      './abc/settings.json',
    );
  });
});
