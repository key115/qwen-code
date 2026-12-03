/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】このファイルの役割: pluginOptionsStorage.ts の substitutePluginVariables() の単体テスト。
// この関数はプラグインのフックや MCP サーバー設定の文字列にある `${QWEN_PLUGIN_ROOT}`（インストール先）、
// `${QWEN_PLUGIN_DATA}`（永続データ用ディレクトリ）、`${CLAUDE_SESSION_ID}` などを実際の値に置き換える。
// 呼び出し元の例: configuration/pluginConfigSubstitution.ts、hooks/hookRunner.ts。
// 重要な仕様は「遅延評価（lazy）」: データディレクトリは getPluginDataDir() が実際に mkdir する副作用を持つため、
// プレースホルダーが現れ、かつ pluginId がある場合にだけ呼ぶ。不要なディレクトリを作らないことを検証する。

// 【補足】getPluginDataDir を呼び出し回数を記録できるモック関数（vi.fn）にし、本物の mkdir を避ける。
// vi.mock のファクトリはファイル先頭に巻き上げ（hoisting）られるが、中で参照する getPluginDataDir は
// 呼び出し時（遅延）に参照されるのでこの順序で問題なく動く。

const getPluginDataDir = vi.fn((id: string) => `/data/${id}`);

vi.mock('../pluginDirectories.js', () => ({
  getPluginDataDir: (id: string) => getPluginDataDir(id),
}));

import { substitutePluginVariables } from './pluginOptionsStorage.js';

describe('substitutePluginVariables', () => {
  // 【補足】テスト間で呼び出し履歴が混ざらないよう毎回クリアする。
  beforeEach(() => {
    getPluginDataDir.mockClear();
  });

  it('substitutes ${QWEN_PLUGIN_ROOT} and ${QWEN_PLUGIN_DATA}', () => {
    const out = substitutePluginVariables(
      'root=${QWEN_PLUGIN_ROOT} data=${QWEN_PLUGIN_DATA}',
      { path: '/plugins/demo', pluginId: 'demo@local' },
    );
    expect(out).toBe('root=/plugins/demo data=/data/demo@local');
    expect(getPluginDataDir).toHaveBeenCalledWith('demo@local');
  });

  // 【補足】Claude Code 向けに作られたプラグイン（upstream）との互換のため、CLAUDE_ 接頭辞の別名も置換されること。
  it('substitutes the ${CLAUDE_*} aliases for upstream plugins', () => {
    const out = substitutePluginVariables(
      'root=${CLAUDE_PLUGIN_ROOT} data=${CLAUDE_PLUGIN_DATA}',
      { path: '/plugins/demo', pluginId: 'demo@local' },
    );
    expect(out).toBe('root=/plugins/demo data=/data/demo@local');
  });

  // 【補足】pluginId が無いとデータディレクトリを特定できないので、プレースホルダーは残し、mkdir も呼ばないこと。
  it('leaves ${*_PLUGIN_DATA} literal and does NOT create a data dir when pluginId is absent (lazy)', () => {
    const out = substitutePluginVariables(
      'root=${QWEN_PLUGIN_ROOT} data=${QWEN_PLUGIN_DATA}',
      { path: '/plugins/demo' },
    );
    expect(out).toBe('root=/plugins/demo data=${QWEN_PLUGIN_DATA}');
    expect(getPluginDataDir).not.toHaveBeenCalled();
  });

  // 【補足】pluginId があっても DATA のプレースホルダーが無ければ getPluginDataDir を呼ばないこと。
  it('does NOT call getPluginDataDir when the DATA placeholder is absent (lazy)', () => {
    const out = substitutePluginVariables('root=${QWEN_PLUGIN_ROOT}', {
      path: '/plugins/demo',
      pluginId: 'demo@local',
    });
    expect(out).toBe('root=/plugins/demo');
    expect(getPluginDataDir).not.toHaveBeenCalled();
  });

  // 【補足】知らない変数（${user_config.x} など他の関数が担当するもの）は変更しないこと。
  it('leaves unrelated placeholders untouched', () => {
    const out = substitutePluginVariables('keep ${SOMETHING_ELSE}', {
      path: '/plugins/demo',
      pluginId: 'demo@local',
    });
    expect(out).toBe('keep ${SOMETHING_ELSE}');
  });

  // 【補足】以下 2 つ: セッション ID は渡されたときだけ置換し、無ければそのまま残すこと。
  it('substitutes ${CLAUDE_SESSION_ID} when sessionId is supplied', () => {
    const out = substitutePluginVariables(
      'sid=${CLAUDE_SESSION_ID} root=${QWEN_PLUGIN_ROOT}',
      { path: '/plugins/demo', sessionId: 'sess-7' },
    );
    expect(out).toBe('sid=sess-7 root=/plugins/demo');
  });

  it('leaves ${CLAUDE_SESSION_ID} literal when sessionId is absent', () => {
    const out = substitutePluginVariables('sid=${CLAUDE_SESSION_ID}', {
      path: '/plugins/demo',
    });
    expect(out).toBe('sid=${CLAUDE_SESSION_ID}');
  });
});
