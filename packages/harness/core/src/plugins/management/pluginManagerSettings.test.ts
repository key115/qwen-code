/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginManagerSettings.ts の createCorePluginManager()（設定と Core の
// 部品を組み合わせて PluginManager を作るファクトリ）と、pluginManager.ts の
// getEnabledPluginIds() / getDisabledPluginIds()（設定の enabledPlugins から ID 一覧を取り出す関数）のテスト。
import { describe, expect, it } from 'vitest';
import { getDisabledPluginIds, getEnabledPluginIds } from './pluginManager.js';
import { createCorePluginManager } from './pluginManagerSettings.js';

// 【補足】ファクトリで作ったマネージャーには Core のリモート ZIP インストーラーが組み込まれていること。
// 実際にダウンロードはせず、http:（HTTPS でない）URL がインストーラーの入力検証で拒否されることで、
// 「インストーラーが未設定」エラーではなく本物のインストーラーまで到達したことを確認している。
it('wires the Core ZIP installer when creating a configured manager', async () => {
  await expect(
    createCorePluginManager().install({
      plugin: 'http://example.test/demo.zip',
      scope: 'user',
    }),
  ).rejects.toThrow('Remote plugin install requires an HTTPS .zip URL.');
});

// 【補足】製品固有のポリシー（除外ルール）を通さず、設定にある有効/無効の記録をすべて素直に返すことを確認する。
// 'host-...' という名前のプラグインも特別扱いされない（除外は製品側の PluginManager サブクラスの責務）。
describe('plugin enabled settings', () => {
  const settings = {
    enabledPlugins: {
      'regular@host-market': true,
      'host-context@host-market': true,
      'host-scan@host-market': false,
      'disabled@other': false,
    },
  };

  it('reads all enabled inventory without a product policy', () => {
    expect(getEnabledPluginIds(settings)).toEqual([
      'regular@host-market',
      'host-context@host-market',
    ]);
  });

  it('reads all disabled inventory without a product policy', () => {
    expect(getDisabledPluginIds(settings)).toEqual([
      'host-scan@host-market',
      'disabled@other',
    ]);
  });
});
