/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Config } from './config.js';
import * as path from 'node:path';
import { getConfigHomeDir } from '../utils/paths.js';

// 【補足】このファイルの役割: Config.isPathAllowed() / validatePathAccess()（config/config.ts）のテスト。
// ツール（ファイル読み書き等）がアクセスしてよいパスは「ワークスペースに含まれるディレクトリ配下」に限られる。
// ユーザー設定ディレクトリ（~/.qwen）は既定では対象外だが、ワークスペースに追加すれば許可されることを確認する。

// 【補足】node:fs をモック化し、実ファイルシステムに依存せず「どのパスも存在するディレクトリ」として扱わせる。
// realpathSync はシンボリックリンク解決をせず入力をそのまま返す。importOriginal で本物を読み込み、
// 一部の関数だけ差し替えている（Mockito の spy に近い部分モック）。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(true),
    statSync: vi.fn().mockReturnValue({
      isDirectory: vi.fn().mockReturnValue(true),
    }),
    realpathSync: vi.fn((p) => p),
  };
});

// 【補足】パス解決も単純化: 実パス変換は恒等関数、親子判定は前方一致だけで行う。
vi.mock('../utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/paths.js')>();
  return {
    ...actual,
    resolveToRealPath: vi.fn((p) => p),
    isSubpath: (parent: string, child: string) => child.startsWith(parent),
  };
});

describe('Config Path Validation', () => {
  let config: Config;
  const targetDir = '/mock/workspace';
  const globalConfigDir = getConfigHomeDir();

  beforeEach(async () => {
    config = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      targetDir,
      sessionId: 'test-session',
      debugMode: false,
      cwd: targetDir,
      model: 'test-model',
    });
    await config.storage.initialize();
  });

  it('should allow access to the user config root if it is added to the workspace', () => {
    const geminiMdPath = path.join(globalConfigDir, 'AGENTS.md');

    // Before adding, it should be denied
    // 追加前はアクセスが拒否されるはず
    expect(config.isPathAllowed(geminiMdPath)).toBe(false);

    // Add to workspace
    // ワークスペースに追加する
    config.getWorkspaceContext().addDirectory(globalConfigDir);

    // Now it should be allowed
    // 追加後は許可されるはず（validatePathAccess は問題なければ null を返す）
    expect(config.isPathAllowed(geminiMdPath)).toBe(true);
    expect(config.validatePathAccess(geminiMdPath, 'read')).toBeNull();
    expect(config.validatePathAccess(geminiMdPath, 'write')).toBeNull();
  });

  // 【補足】プロジェクトのワークスペース（targetDir）配下は最初から許可されていることを確認する。
  it('should still allow project workspace paths', () => {
    const workspacePath = path.join(targetDir, 'src/index.ts');
    expect(config.isPathAllowed(workspacePath)).toBe(true);
    expect(config.validatePathAccess(workspacePath, 'read')).toBeNull();
  });
});
