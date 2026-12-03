/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config（config/config.ts）のプラグインエラー保持の仕組みのテスト。
// プラグインのエラーは 2 つの区画（partition）に分けて保持される:
//   - ローカル読み込み時のエラー（setPluginErrors）
//   - 同期（リモートからのダウンロード等）時のエラー（setPluginSyncErrors）
// getPluginErrors() は両者を連結して返す。

import { describe, expect, it } from 'vitest';
import { Config } from './config.js';
import type { PluginError } from '../plugins/types.js';

describe('Config plugin error partitions', () => {
  it('updates synchronization errors without erasing local loader errors', () => {
    // 【補足】Object.create(Config.prototype) でコンストラクタを通さずにインスタンスを作る。
    // コンストラクタの重い初期化を避け、エラー保持メソッドだけを単体で試すためのテクニック。
    const config = Object.create(Config.prototype) as Config;
    const localError: PluginError = {
      type: 'generic-error',
      source: 'local',
      plugin: 'local-plugin',
      error: 'local load failed',
    };
    const syncError: PluginError = {
      type: 'generic-error',
      source: 'sync',
      plugin: 'synced-plugin',
      pluginId: 'synced-plugin',
      error: 'download failed',
      hint: 'Retry after the source has been fixed.',
    };

    config.setPluginErrors([localError]);
    config.setPluginSyncErrors([syncError]);
    expect(config.getPluginErrors()).toEqual([localError, syncError]);

    // 【補足】同期エラーを空にしてもローカルのエラーは消えないこと（区画が独立していること）を確認。
    // 同期の再実行でローカル読み込み失敗の情報が失われると、ユーザーが原因を追えなくなる。
    config.setPluginSyncErrors([]);
    expect(config.getPluginErrors()).toEqual([localError]);
  });
});
