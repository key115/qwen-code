/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import { createSettingsAccessor } from './settingsAccessorFactory.js';
import { Storage } from '../../config/storage.js';
import { CONFIG_DIR } from '../../utils/paths.js';

// 【補足】このファイルの役割: settingsAccessorFactory.ts の createSettingsAccessor() の単体テスト。
// このアクセサは「権限ルールの出所（source）」ごとに設定ファイル（ユーザー: ~/.qwen/settings.json、
// プロジェクト: <project>/.qwen/settings.json、ローカル: settings.local.json）を読み、JSON を返す。
// 本番では packages/harness/core/src/config/config.ts から生成され、permissionsLoader.ts が
// 権限ルールを読み込むのに使う。

// 【補足】node:fs モジュール全体を自動モック化する。実ファイルを読まずに、各テストで
// existsSync / readFileSync の戻り値を差し替え、「どのパスを読んだか」を検査するため。
// vi.mock は import より先に評価される（巻き上げ / hoisting）ので、上の import にも効く。
vi.mock('node:fs');

describe('createSettingsAccessor', () => {
  let storage: Storage;

  // 【補足】Storage（設定ファイルのパスを知るクラス）は、必要な 2 メソッドだけを持つ偽オブジェクトにする。
  // `as unknown as Storage` は型チェックを通すための二段キャスト（Java の強制キャストに近い）。
  // グローバル設定のパスは静的メソッドなので vi.spyOn で固定値を返させる。
  beforeEach(() => {
    storage = {
      getWorkspaceSettingsPath: () =>
        `/project/${CONFIG_DIR}/settings.json`,
      getWorkspaceLocalSettingsPath: () =>
        `/project/${CONFIG_DIR}/settings.local.json`,
    } as unknown as Storage;

    vi.spyOn(Storage, 'getGlobalSettingsPath').mockReturnValue(
      '/home/user/.qwen/settings.json',
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】有効な出所が user → project → local の順で返ること。この順序は後段で
  // ルールを合成するときの優先度に関わるため固定されている必要がある。
  it('returns enabled sources in correct order', () => {
    const accessor = createSettingsAccessor({ storage });
    expect(accessor.getEnabledSources()).toEqual([
      'userSettings',
      'projectSettings',
      'localSettings',
    ]);
  });

  // 【補足】additionalSources（例: 管理者ポリシー policySettings）を渡すと末尾に追加されること。
  it('includes additional sources when provided', () => {
    const accessor = createSettingsAccessor({
      storage,
      additionalSources: ['policySettings'],
    });
    expect(accessor.getEnabledSources()).toEqual([
      'userSettings',
      'projectSettings',
      'localSettings',
      'policySettings',
    ]);
  });

  // 【補足】以下 3 つは、出所ごとに正しいファイルパスを読み、JSON をパースして返すことを確認する。
  it('reads user settings from global path', () => {
    const settingsJson = {
      permissions: { allow: ['read_file: src/**'] },
    };
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settingsJson));

    const accessor = createSettingsAccessor({ storage });
    const result = accessor.getSettingsForSource('userSettings');

    expect(fs.readFileSync).toHaveBeenCalledWith(
      '/home/user/.qwen/settings.json',
      'utf-8',
    );
    expect(result).toEqual(settingsJson);
  });

  it('reads project settings from workspace path', () => {
    const settingsJson = {
      permissions: { deny: ['bash: rm -rf /'] },
    };
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(settingsJson));

    const accessor = createSettingsAccessor({ storage });
    const result = accessor.getSettingsForSource('projectSettings');

    expect(fs.readFileSync).toHaveBeenCalledWith(
      `/project/${CONFIG_DIR}/settings.json`,
      'utf-8',
    );
    expect(result).toEqual(settingsJson);
  });

  it('reads local settings from workspace local path', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('{"permissions": {}}');

    const accessor = createSettingsAccessor({ storage });
    accessor.getSettingsForSource('localSettings');

    expect(fs.readFileSync).toHaveBeenCalledWith(
      `/project/${CONFIG_DIR}/settings.local.json`,
      'utf-8',
    );
  });

  // 【補足】以下 3 つは異常系: ファイルなし・未対応の出所（session はメモリ上のみでファイルがない）・
  // 不正な JSON のいずれでも例外を投げず null を返すこと。起動を設定ミスで止めないための仕様。
  it('returns null for non-existent files', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);

    const accessor = createSettingsAccessor({ storage });
    expect(accessor.getSettingsForSource('userSettings')).toBeNull();
  });

  it('returns null for unsupported sources like session', () => {
    const accessor = createSettingsAccessor({ storage });
    expect(accessor.getSettingsForSource('session')).toBeNull();
  });

  it('returns null on parse error', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('not valid json');

    const accessor = createSettingsAccessor({ storage });
    expect(accessor.getSettingsForSource('userSettings')).toBeNull();
  });
});
