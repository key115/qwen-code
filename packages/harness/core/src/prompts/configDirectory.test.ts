/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: 設定ディレクトリのパスを環境変数で差し替えたとき、
// プロンプト中のメモリ説明（snippets.ts の renderUserMemory()）に、その差し替え後の
// 完全なユーザー設定ルートが表示されることを検証する。
// ブランド定数（config/brand.ts）は「モジュール読み込み時」に環境変数を読むため、
// 1. vi.stubEnv() で環境変数を設定し、
// 2. vi.resetModules() でモジュールキャッシュを捨て、
// 3. await import() で snippets.js（とその依存の brand.ts）を読み直す
// という手順が必要。静的 import だとテスト開始前に評価済みで、差し替えが反映されない。
// BRAND_ENV_PREFIX を 'EXAMPLE_' にすることで、EXAMPLE_CONFIG_DIR などを読むようになる。
describe('configured paths in core prompts', () => {
  beforeEach(() => {
    vi.stubEnv('BRAND_ENV_PREFIX', 'EXAMPLE_');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】EXAMPLE_CONFIG_DIR（および中国版向けの EXAMPLE_CN_CONFIG_DIR）を '/tmp/full-root' にすると、
  // グローバルメモリの場所が `Global (/tmp/full-root/)` と表示されること。
  // ディレクトリ名（CONFIG_DIR_NAME = 'abc'）ではなくフルパスが出ることが重要。
  it('shows the complete user root in memory prompts', async () => {
    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', '/tmp/full-root');
    vi.stubEnv('EXAMPLE_CN_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CN_CONFIG_DIR', '/tmp/full-root');
    vi.resetModules();
    const { renderUserMemory } = await import('./snippets.js');

    const expectedRoot = path.join('/tmp/full-root');
    expect(renderUserMemory('remember this')).toContain(
      `Global (${expectedRoot}/)`,
    );
  });

});
