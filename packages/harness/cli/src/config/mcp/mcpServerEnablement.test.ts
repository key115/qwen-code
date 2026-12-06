/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp/mcpServerEnablement.ts のテスト。MCP サーバー
// （Model Context Protocol でツールを提供する外部プロセス/HTTP サービス）を読み込んでよいかの判定を検証する:
//   - McpServerEnablementManager: セッション中だけの無効化と、設定ファイルの `disabled` による永続的な無効化を
//     組み合わせて表示状態を作るシングルトン（アプリ全体で 1 個だけのインスタンス）
//   - canLoadServer(): 許可リスト（allowlist）・除外リスト（excludelist）・セッション無効化・ファイル無効化の順で
//     読み込み可否と、拒否理由（blockType）を返す
//   - normalizeServerId / isInSettingsList: サーバー名の正規化と、旧形式 `ext:<拡張>:<名前>` との互換照合
import { loadSettings } from '../../test-utils/resolveSettings.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LoadedSettings } from '../settings.js';

import {
  McpServerEnablementManager,
  canLoadServer,
  normalizeServerId,
  isInSettingsList,
  type EnablementCallbacks,
} from './mcpServerEnablement.js';

// Mutable session view used by the enablement tests; no disk loading is needed.
// 有効・無効のテストで使う変更可能なセッションビュー。ディスクからの読み込みは不要。
// 【補足】`merged.mcpServers` として見えるオブジェクト。テストごとに中身を書き換えて、設定ファイル上の
// `disabled` フィールドの変化を模擬する（同じオブジェクト参照を保持したまま中身だけを変える）。
const mockMergedMcpServers: Record<string, { disabled?: boolean }> = {};
const sessionSettings = {
  merged: { mcpServers: mockMergedMcpServers },
} as unknown as LoadedSettings;

// 【補足】loadSettings を呼ばれたかどうかだけ監視できる空のモックにする。マネージャーが渡された設定ビューを
// 使わずに設定を読み直していないか（余計なディスク読み込みをしていないか）を検査するため。
vi.mock('../../test-utils/resolveSettings.js', () => ({ loadSettings: vi.fn() }));

// 【補足】canLoadServer に渡す有効/無効判定コールバックの偽物。セッション無効化とファイル上の有効状態を固定値で返す。
function createMockEnablement(
  sessionDisabled: boolean,
  fileEnabled: boolean,
): EnablementCallbacks {
  return {
    isSessionDisabled: () => sessionDisabled,
    isFileEnabled: () => Promise.resolve(fileEnabled),
  };
}

// 【補足】各テストの前後で resetInstance() を呼び、シングルトンの状態（セッション無効化リスト）を初期化する。
// これをしないと、前のテストで無効化したサーバーが次のテストに残ってしまう。
describe('McpServerEnablementManager', () => {
  let manager: McpServerEnablementManager;

  beforeEach(() => {
    for (const k of Object.keys(mockMergedMcpServers)) {
      delete mockMergedMcpServers[k];
    }
    McpServerEnablementManager.resetInstance();
    manager = McpServerEnablementManager.getInstance();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    McpServerEnablementManager.resetInstance();
  });

  // 【補足】コールバックは呼ばれるたびに settings.merged を読み直し（getter で毎回最新値を返すよう模擬）、
  // 設定変更を即座に反映すること、かつ loadSettings で設定を再読み込みしないことを確認する。
  it('reads the current session projection without loading settings again', async () => {
    vi.mocked(loadSettings).mockClear();
    let merged = { mcpServers: { server: { disabled: true } } };
    const settings = {
      get merged() {
        return merged;
      },
    } as unknown as LoadedSettings;
    const callbacks = manager.getEnablementCallbacks(settings);
    expect(await callbacks.isFileEnabled('server')).toBe(false);
    merged = { mcpServers: { server: { disabled: false } } };
    expect(await callbacks.isFileEnabled('server')).toBe(true);
    expect(
      manager.getAllDisplayStates(['server'], settings)['server'].enabled,
    ).toBe(true);
    expect(loadSettings).not.toHaveBeenCalled();
  });

  // 【補足】定義なし → 有効、disabled: true → 無効、定義を削除 → 再び有効、と設定の変化に追従すること。
  it('reflects the settings.json `disabled` field via callbacks', async () => {
    const callbacks = manager.getEnablementCallbacks(sessionSettings);
    expect(await callbacks.isFileEnabled('server')).toBe(true);
    mockMergedMcpServers['server'] = { disabled: true };
    expect(await callbacks.isFileEnabled('server')).toBe(false);
    delete mockMergedMcpServers['server'];
    expect(await callbacks.isFileEnabled('server')).toBe(true);
  });

  // 【補足】別プロジェクトの設定でコールバックを作っても、先に作ったコールバックは元のプロジェクトの設定を見続けること。
  // 複数プロジェクト（ワークスペース）を同時に扱う場合に、状態が混ざらないための確認。
  it('keeps runtime callbacks and display state bound to their original project', async () => {
    const originalSettings = {
      merged: { mcpServers: { server: { disabled: true } } },
    } as unknown as LoadedSettings;
    const otherSettings = {
      merged: { mcpServers: { server: { disabled: false } } },
    } as unknown as LoadedSettings;
    const original = manager.getEnablementCallbacks(originalSettings);
    const otherProject = manager.getEnablementCallbacks(otherSettings);

    expect(await original.isFileEnabled('server')).toBe(false);
    expect(await otherProject.isFileEnabled('server')).toBe(true);
    expect(
      manager.getAllDisplayStates(['server'], originalSettings)['server']
        .enabled,
    ).toBe(false);
  });

  // 【補足】表示状態は enabled（最終的に有効か）・isSessionDisabled（このセッションだけ無効）・
  // isPersistentDisabled（設定ファイルで無効）の組み合わせ。`/mcp` 一覧などの UI 表示に使われる【推測】。
  it('returns the right composed display state', () => {
    mockMergedMcpServers['file-disabled'] = { disabled: true };
    manager.disableForSession('session-disabled');

    expect(manager.getDisplayState('enabled', sessionSettings)).toEqual({
      enabled: true,
      isSessionDisabled: false,
      isPersistentDisabled: false,
    });
    expect(
      manager.getDisplayState('file-disabled', sessionSettings)
        .isPersistentDisabled,
    ).toBe(true);
    expect(
      manager.getDisplayState('session-disabled', sessionSettings)
        .isSessionDisabled,
    ).toBe(true);
  });

  // 【補足】サーバー名は大文字小文字を区別せずに照合する（'PlayWright' と 'playwright' は同じ）。
  it('matches stored entries case-insensitively', () => {
    mockMergedMcpServers['PlayWright'] = { disabled: true };
    expect(
      manager.getDisplayState('playwright', sessionSettings)
        .isPersistentDisabled,
    ).toBe(true);
  });

  // 【補足】getInstance() は毎回同じインスタンスを返し、セッション無効化の状態を共有する（シングルトンの確認）。
  it('shares session state across getInstance calls', () => {
    const instance1 = McpServerEnablementManager.getInstance();
    const instance2 = McpServerEnablementManager.getInstance();

    instance1.disableForSession('test-server');

    expect(instance2.isSessionDisabled('test-server')).toBe(true);
    expect(instance1).toBe(instance2);
  });
});

// 【補足】読み込み可否の判定。拒否時は blockType で理由を返す:
// 'allowlist'（許可リストに無い）/ 'excludelist'（除外リストにある）/ 'session'（セッションで無効化）/
// 'enablement'（設定ファイルで無効化）。制約が何も無ければ allowed: true。
describe('canLoadServer', () => {
  it('blocks when server is not in allowlist', async () => {
    const result = await canLoadServer('s', {
      allowedList: ['other'],
    });
    expect(result.blockType).toBe('allowlist');
  });

  it('blocks when server is in excludelist', async () => {
    const result = await canLoadServer('s', {
      excludedList: ['s'],
    });
    expect(result.blockType).toBe('excludelist');
  });

  it('blocks when server is session-disabled', async () => {
    const result = await canLoadServer('s', {
      enablement: createMockEnablement(true, true),
    });
    expect(result.blockType).toBe('session');
  });

  it('blocks when server is file-disabled', async () => {
    const result = await canLoadServer('s', {
      enablement: createMockEnablement(false, false),
    });
    expect(result.blockType).toBe('enablement');
  });

  it('allows when no restrictions', async () => {
    const result = await canLoadServer('s', {});
    expect(result.allowed).toBe(true);
  });

  it('allows when server passes all checks', async () => {
    const result = await canLoadServer('s', {
      allowedList: ['s'],
      enablement: createMockEnablement(false, true),
    });
    expect(result.allowed).toBe(true);
  });
});

// 【補足】normalizeServerId は前後の空白を除いて小文字化する。isInSettingsList は旧形式
// 'ext:github:mcp'（拡張機能が提供するサーバーの ID）を名前 'mcp' と照合でき、その場合は非推奨の警告文を返す。
describe('helper functions', () => {
  it('normalizeServerId lowercases and trims', () => {
    expect(normalizeServerId('  PlayWright  ')).toBe('playwright');
  });

  it('isInSettingsList supports ext: backward compat', () => {
    expect(isInSettingsList('playwright', ['playwright']).found).toBe(true);
    expect(isInSettingsList('ext:github:mcp', ['mcp']).found).toBe(true);
    expect(
      isInSettingsList('ext:github:mcp', ['mcp']).deprecationWarning,
    ).toBeTruthy();
  });
});
