/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: 設定ディレクトリ名をブランド用の環境変数で変更した場合
// （通常の `.qwen` ではなく任意の名前）に、設定ファイルと .env がその選ばれたディレクトリからだけ
// 読まれることを検証するテスト。
// - BRAND_ENV_PREFIX=EXAMPLE_ で環境変数の接頭辞を EXAMPLE_ にし、EXAMPLE_CONFIG_DIR_NAME=abc で
//   プロジェクト側の設定ディレクトリ名を `abc` に、EXAMPLE_CONFIG_DIR でユーザー設定の場所を指定している。
// - 既定名に相当する `.example` にも別内容のファイルを置き、そちらが誤って読まれないことを確認する。
// - 対象は ../test-utils/resolveSettings.ts（= ./settings.ts の再エクスポート）の loadSettings / loadEnvironment と、
//   @qwen-code/core の Storage（設定ファイルのパスを決めるクラス）。
describe('settings with a configured directory name', () => {
  let tempRoot: string;
  let workspace: string;
  let userConfigRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-config-name-'));
    workspace = path.join(tempRoot, 'workspace');
    userConfigRoot = path.join(tempRoot, 'user-config-root');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(userConfigRoot, { recursive: true });

    // 【補足】ディレクトリ名はモジュール読み込み時に環境変数から決まる（定数として確定する）ため、環境変数を
    // 差し替えた後に vi.resetModules() でキャッシュを捨て、各テスト内で動的 import し直している。
    vi.stubEnv('BRAND_ENV_PREFIX', 'EXAMPLE_');
    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', userConfigRoot);
    vi.resetModules();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  // 【補足】ワークスペース設定（project settings）が `abc/settings.json` から読まれ、`.example/settings.json`
  // （LEGACY.md）は無視されることを確認する。
  // ユーザー設定で folderTrust を無効にしているのは、信頼確認なしでプロジェクト設定を読ませるため。
  it('loads workspace settings only from the selected directory', async () => {
    await fs.writeFile(
      path.join(userConfigRoot, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: false } } }),
    );
    await fs.mkdir(path.join(workspace, 'abc'), { recursive: true });
    await fs.mkdir(path.join(workspace, '.example'), { recursive: true });
    await fs.writeFile(
      path.join(workspace, 'abc', 'settings.json'),
      JSON.stringify({ context: { fileName: 'CUSTOM.md' } }),
    );
    await fs.writeFile(
      path.join(workspace, '.example', 'settings.json'),
      JSON.stringify({ context: { fileName: 'LEGACY.md' } }),
    );

    const { loadSettings } = await import('../test-utils/resolveSettings.js');
    const { Storage } = await import('@qwen-code/core');
    const settings = loadSettings(workspace);

    expect(new Storage(workspace).getWorkspaceSettingsPath()).toBe(
      path.join(workspace, 'abc', 'settings.json'),
    );
    expect(settings.project.path).toBe(
      path.join(workspace, 'abc', 'settings.json'),
    );
    expect(settings.project.settings.context?.fileName).toBe('CUSTOM.md');
  });

  // 【補足】プロジェクトの .env も `abc/.env` だけが読まれることを確認する。ユーザー側 .env（user）や
  // `.example/.env`（legacy）より、選ばれたプロジェクト設定ディレクトリの値（selected）が優先される。
  // vi.stubEnv(key, undefined) は「テスト中はその環境変数を未設定にする」指定で、ホスト環境の値の混入を防ぐ。
  it('loads the project environment only from the selected directory', async () => {
    await fs.mkdir(path.join(workspace, 'abc'), { recursive: true });
    await fs.mkdir(path.join(workspace, '.example'), { recursive: true });
    await fs.writeFile(
      path.join(userConfigRoot, '.env'),
      'CUSTOM_DIR_ENV=user\n',
    );
    await fs.writeFile(
      path.join(workspace, 'abc', '.env'),
      'CUSTOM_DIR_ENV=selected\n',
    );
    await fs.writeFile(
      path.join(workspace, '.example', '.env'),
      'CUSTOM_DIR_ENV=legacy\n',
    );
    vi.stubEnv('CUSTOM_DIR_ENV', undefined);

    const { loadEnvironment } = await import(
      '../test-utils/resolveSettings.js'
    );
    loadEnvironment({}, workspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['CUSTOM_DIR_ENV']).toBe('selected');
  });

  // 【補足】プロジェクト側に .env が無い場合は、ユーザー設定ディレクトリの .env にフォールバックすることを確認する。
  it('falls back to the user config environment', async () => {
    await fs.writeFile(
      path.join(userConfigRoot, '.env'),
      'USER_CONFIG_ENV=user\n',
    );
    vi.stubEnv('USER_CONFIG_ENV', undefined);

    const { loadEnvironment } = await import(
      '../test-utils/resolveSettings.js'
    );
    loadEnvironment({}, workspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['USER_CONFIG_ENV']).toBe('user');
  });

  // 【補足】次の .env はどれも読まれてはいけないことを確認する:
  //   1. ワークスペース直下の普通の .env（アプリ自身の .env と衝突させないため）
  //   2. 親ディレクトリ直下の .env
  //   3. 親ディレクトリにある設定ディレクトリ（tempRoot/abc）の .env
  // 親ディレクトリをさかのぼって意図しない .env を読み込むと、無関係な秘密情報や設定が混入するおそれがある。
  it('ignores ordinary and parent config environment files', async () => {
    const parentConfigDir = path.join(tempRoot, 'abc');
    await fs.mkdir(parentConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(workspace, '.env'),
      'WORKSPACE_ORDINARY_ENV=workspace\n',
    );
    await fs.writeFile(
      path.join(tempRoot, '.env'),
      'PARENT_ORDINARY_ENV=parent\n',
    );
    await fs.writeFile(
      path.join(parentConfigDir, '.env'),
      'PARENT_CONFIG_ENV=parent-config\n',
    );
    vi.stubEnv('WORKSPACE_ORDINARY_ENV', undefined);
    vi.stubEnv('PARENT_ORDINARY_ENV', undefined);
    vi.stubEnv('PARENT_CONFIG_ENV', undefined);

    const { loadEnvironment } = await import(
      '../test-utils/resolveSettings.js'
    );
    loadEnvironment({}, workspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['WORKSPACE_ORDINARY_ENV']).toBeUndefined();
    expect(process.env['PARENT_ORDINARY_ENV']).toBeUndefined();
    expect(process.env['PARENT_CONFIG_ENV']).toBeUndefined();
  });
});
