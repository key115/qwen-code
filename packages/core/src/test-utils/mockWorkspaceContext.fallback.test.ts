/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: realpathSync が使えない（モックされて常に失敗する）環境で、
// createMockWorkspaceContext() が字面どおり（lexical）のパス比較にフォールバックすることを検証する。
// fs をモックしている他のテストからも mockWorkspaceContext を安全に使えるようにするための確認。
// node:fs をファイル全体でモックするため、mockWorkspaceContext.test.ts とは別ファイルにしている。

import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import * as fs from 'node:fs';

// 【補足】code='ENOENT' だが path プロパティを持たないエラーを投げる関数。vi.hoisted で作るのは、
// ファイル先頭へ巻き上げられる vi.mock のファクトリから参照するため。
const throwMissingPath = vi.hoisted(() => () => {
  const error = new Error('mocked missing path') as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  throw error;
});

// 【補足】node:fs のうち realpathSync だけを「常に ENOENT を投げる」モックに置き換える。他は本物のまま。
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    realpathSync: vi.fn(throwMissingPath),
  };
});

import { createMockWorkspaceContext } from './mockWorkspaceContext.js';

const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));

describe('createMockWorkspaceContext filesystem fallback', () => {
  // 【補足】realpath が使えなくても、ルート配下は内側、似た接頭辞の兄弟ディレクトリは外側と判定できること。
  it('uses lexical containment when canonicalization is unavailable', () => {
    const workspace = createMockWorkspaceContext(rootDir);

    expect(
      workspace.isPathWithinWorkspace(path.join(rootDir, 'missing.txt')),
    ).toBe(true);
    expect(workspace.isPathWithinWorkspace(`${rootDir}-sibling`)).toBe(false);
  });

  // 【補足】path 情報の無い ENOENT は canonicalizeForContainment() が入力パスをそのまま返す分岐を通ることの確認。
  it('uses lexical containment when ENOENT has no path', () => {
    const workspace = createMockWorkspaceContext(rootDir);

    expect(
      workspace.isPathWithinWorkspace(path.join(rootDir, 'missing.txt')),
    ).toBe(true);
  });

  // 【補足】Node のエラーではない例外（TypeError）を投げるスタブでも、字面どおりの比較になることを確認。
  it('uses lexical containment for non-Node filesystem stubs', () => {
    vi.mocked(fs.realpathSync).mockImplementation(() => {
      throw new TypeError('mocked filesystem call');
    });
    const workspace = createMockWorkspaceContext(rootDir);

    expect(workspace.isPathWithinWorkspace(`${rootDir}-sibling`)).toBe(false);
    expect(
      workspace.isPathWithinWorkspace(path.join(rootDir, 'missing.txt')),
    ).toBe(true);
  });
});

// 【補足】テストで差し替えた realpathSync の実装を、毎回の後で既定の ENOENT 版に戻す。
afterEach(() => {
  vi.mocked(fs.realpathSync).mockImplementation(throwMissingPath);
});

afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
});
