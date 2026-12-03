/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./support.ts の getPluginEnvironment() を検証する。
// プラグインに属する MCP サーバーを起動するとき、プラグインのルート／データディレクトリを
// 環境変数（QWEN_PLUGIN_* と上流互換の CLAUDE_PLUGIN_*）として渡す処理が対象。
// 設定値の ${CLAUDE_PLUGIN_ROOT} 展開や stdio 子プロセスの環境変数で使われる。

import { beforeEach, expect, it, vi } from 'vitest';

// 【補足】データディレクトリ解決をモック化（実ファイルシステムにディレクトリを作らせないため）。
// vi.hoisted で vi.mock のファクトリより先に関数を用意する。
const getPluginDataDir = vi.hoisted(() => vi.fn(() => '/data/plugin'));
vi.mock('../../../plugins/pluginDirectories.js', () => ({ getPluginDataDir }));

import { getPluginEnvironment } from './support.js';

beforeEach(() => getPluginDataDir.mockClear());

// 【補足】id があればルートとデータの両方を、2 系統の変数名でセットすること。
it('supplies Qwen plugin paths to MCP processes', () => {
  expect(getPluginEnvironment({
    name: 'demo',
    path: '/plugins/demo',
    id: 'demo@local',
  })).toEqual({
    QWEN_PLUGIN_ROOT: '/plugins/demo',
    QWEN_PLUGIN_DATA: '/data/plugin',
    CLAUDE_PLUGIN_ROOT: '/plugins/demo',
    CLAUDE_PLUGIN_DATA: '/data/plugin',
  });
  expect(getPluginDataDir).toHaveBeenCalledWith('demo@local');
});

// 【補足】id が空ならデータディレクトリを割り当てず（getPluginDataDir も呼ばず）、ルートだけを渡す。
// 空 id で共有ディレクトリが作られて別プラグインとデータが混ざるのを防ぐ【推測】。
it('does not allocate plugin data for an empty owner id', () => {
  expect(getPluginEnvironment({
    name: 'demo',
    path: '/plugins/demo',
    id: '',
  })).toEqual({
    QWEN_PLUGIN_ROOT: '/plugins/demo',
    CLAUDE_PLUGIN_ROOT: '/plugins/demo',
  });
  expect(getPluginDataDir).not.toHaveBeenCalled();
});
