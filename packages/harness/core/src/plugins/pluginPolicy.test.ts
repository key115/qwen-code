/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginPolicy.ts（組織ポリシーによるプラグインのブロック判定）の単体テスト。
// 設定 plugins.blockedMarketplaces に書かれたマーケットプレイスのプラグインだけが
// 「ポリシーで強制無効」と判定され、名前比較は大文字小文字を区別しないことを確認する。
// 本番では management/pluginEnableDisable.ts や pluginRuntimeState.ts がこの判定を使う。

import { describe, expect, it } from 'vitest';
import {
  getEffectiveBlockedMarketplaces,
  isPluginBlockedByPolicy,
} from './pluginPolicy.js';

describe('pluginPolicy', () => {
  // 【補足】ブロック一覧は小文字化＋重複除去される（'Enterprise' と 'enterprise' は 1 件にまとまる）。
  it('normalizes and deduplicates configured marketplace blocks', () => {
    expect(getEffectiveBlockedMarketplaces([])).toEqual([]);
    expect(getEffectiveBlockedMarketplaces(['Enterprise', 'enterprise'])).toEqual([
      'enterprise',
    ]);
  });

  // 【補足】特定のマーケットプレイス名（qoder-bundler）を暗黙にブロックしないことの回帰テスト。
  // ブロックは設定に明示された場合だけ、という方針を固定する。
  it('does not treat qoder-bundler as an implicit policy block', () => {
    expect(
      isPluginBlockedByPolicy('qoder-create-plugin@qoder-bundler', {
        plugins: {},
      }),
    ).toBe(false);
  });

  // 【補足】プラグイン ID 'demo@QODER-BUNDLER' の '@' 以降（マーケットプレイス名）が
  // 設定値 'qoder-bundler' と大文字小文字を無視して一致すればブロックされる。
  it('matches configured marketplace blocks case-insensitively', () => {
    expect(
      isPluginBlockedByPolicy('demo@QODER-BUNDLER', {
        plugins: { blockedMarketplaces: ['qoder-bundler'] },
      }),
    ).toBe(true);
  });
});
