/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: installedPluginsManager.ts の isPluginInstalledForCwd() のテスト。
// プラグインのインストール記録にはスコープ（user / project / local）があり、project・local スコープは
// 特定のプロジェクトディレクトリ（projectPath）でだけ有効。グローバルな isPluginInstalled() は
// スコープを無視して「どこかに記録があれば true」を返すため、現在の作業ディレクトリ（cwd）で
// 本当に有効かどうかを判定する isPluginInstalledForCwd() が必要になった。その振る舞いを検証する。
// 環境変数 ENV_PLUGIN_CACHE_DIR を一時ディレクトリに向け、実際の ~/.qwen 配下を汚さないようにしている。
import { ENV_PLUGIN_CACHE_DIR } from "../../config/brand.js";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  invalidateInstalledPluginsCache,
  isPluginInstalled,
  isPluginInstalledForCwd,
} from './installedPluginsManager.js';



let workspaceRoot: string;
let pluginsDir: string;
// 【補足】テスト前の環境変数の値を退避し、afterEach で元に戻す（他テストへの副作用防止）。
const originalCacheDir = process.env[ENV_PLUGIN_CACHE_DIR];

function v2Path(): string {
  return join(pluginsDir, 'installed_plugins_v2.json');
}

// 【補足】installed_plugins_v2.json を指定内容で直接書き込み、「インストール済み」状態を用意するヘルパー。
// plugins のキーは「プラグイン名@マーケットプレイス名」、値はスコープごとのインストール記録の配列。
function seedV2(plugins: Record<string, unknown[]>): void {
  writeFileSync(v2Path(), JSON.stringify({ version: 2, plugins }));
}

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'iplugins-cwd-'));
  pluginsDir = workspaceRoot;
  process.env[ENV_PLUGIN_CACHE_DIR] = pluginsDir;
  mkdirSync(pluginsDir, { recursive: true });
  // 【補足】installedPluginsManager はモジュール内に読み込み結果をキャッシュするため、
  // テストごとに破棄しないと前のテストの状態が見えてしまう。
  invalidateInstalledPluginsCache();
});

afterEach(() => {
  invalidateInstalledPluginsCache();
  if (originalCacheDir === undefined) {
    delete process.env[ENV_PLUGIN_CACHE_DIR];
  } else {
    process.env[ENV_PLUGIN_CACHE_DIR] = originalCacheDir;
  }
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('isPluginInstalledForCwd', () => {
  // 【補足】記録が 1 件もなければ、cwd 判定版・グローバル版ともに false。
  it('returns false when the plugin has no installation records at all', () => {
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectA')).toBe(
      false,
    );
    expect(isPluginInstalled('worker@jet-skills')).toBe(false);
  });

  // 【補足】user スコープはユーザー全体に有効なので、どのプロジェクトでも true。
  it('returns true for a user-scope install regardless of cwd', () => {
    seedV2({
      'worker@jet-skills': [
        { scope: 'user', installPath: '/cache/worker', version: '1.0.0' },
      ],
    });
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectA')).toBe(
      true,
    );
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectB')).toBe(
      true,
    );
    expect(isPluginInstalled('worker@jet-skills')).toBe(true);
  });

  // 【補足】local スコープ（そのプロジェクト専用・個人用）のインストールは、インストールした
  // プロジェクトでのみ true、別プロジェクトでは false になることを検証する。本テストの中心ケース。
  it('returns true in the installing project and false in another project for a local-scope install', () => {
    seedV2({
      'worker@jet-skills': [
        {
          scope: 'local',
          installPath: '/cache/worker/local',
          version: 'local',
          projectPath: '/projectA',
        },
      ],
    });

    // Global isPluginInstalled sees the record from any cwd — the bug.
    // グローバルな isPluginInstalled は、どの cwd からでも記録が見えてしまう。これが問題（バグ）の原因。
    expect(isPluginInstalled('worker@jet-skills')).toBe(true);

    // isPluginInstalledForCwd respects the per-project scope.
    // isPluginInstalledForCwd はプロジェクト単位のスコープを尊重する。
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectA')).toBe(
      true,
    );
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectB')).toBe(
      false,
    );
  });

  // 【補足】cwd がプロジェクトのサブディレクトリでも、そのプロジェクト内とみなして true になること。
  it('returns true when the cwd is a subdirectory of the local-scope projectPath', () => {
    seedV2({
      'worker@jet-skills': [
        {
          scope: 'local',
          installPath: '/cache/worker/local',
          version: 'local',
          projectPath: '/projectA',
        },
      ],
    });
    expect(
      isPluginInstalledForCwd('worker@jet-skills', '/projectA/subdir'),
    ).toBe(true);
  });

  // 【補足】同じプラグインが複数プロジェクトに入っている場合、どれか 1 つでも cwd に該当すれば true。
  it('returns true when at least one of multiple entries applies to the cwd', () => {
    seedV2({
      'worker@jet-skills': [
        {
          scope: 'local',
          installPath: '/cache/worker/local',
          version: 'local',
          projectPath: '/projectA',
        },
        {
          scope: 'local',
          installPath: '/cache/worker/local',
          version: 'local',
          projectPath: '/projectC',
        },
      ],
    });
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectA')).toBe(
      true,
    );
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectC')).toBe(
      true,
    );
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectB')).toBe(
      false,
    );
  });

  // 【補足】project スコープ（チーム共有のプロジェクト設定）も local と同様に projectPath で判定される。
  it('returns true for a project-scope install in the matching project, false in others', () => {
    seedV2({
      'worker@jet-skills': [
        {
          scope: 'project',
          installPath: '/cache/worker/project',
          version: '1.0.0',
          projectPath: '/projectA',
        },
      ],
    });
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectA')).toBe(
      true,
    );
    expect(isPluginInstalledForCwd('worker@jet-skills', '/projectB')).toBe(
      false,
    );
  });
});
