/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mockWorkspaceContext.ts の createMockWorkspaceContext() が、
// 本物の WorkspaceContext に近い包含判定（isPathWithinWorkspace）をすることを、実際の一時ディレクトリと
// シンボリックリンクを使って検証する。モックが甘い判定をすると、ツールのテストが
// 「ワークスペース外へのアクセス拒否」というセキュリティ上重要な挙動を正しく確認できなくなるため。

import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createMockWorkspaceContext } from './mockWorkspaceContext.js';

describe('createMockWorkspaceContext', () => {
  // 【補足】まだ存在しないファイル（これから書き込む予定のパス）でも、ルート配下ならワークスペース内と判定する。
  it('accepts missing descendants under a workspace root', () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    try {
      const workspace = createMockWorkspaceContext(rootDir);

      expect(
        workspace.isPathWithinWorkspace(path.join(rootDir, 'missing.txt')),
      ).toBe(true);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // 【補足】単純な文字列の前方一致だと `/tmp/ws-sibling` が `/tmp/ws` の中と誤判定される。それを防げているかの確認。
  it('does not treat a similarly prefixed sibling as inside the workspace', () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    try {
      const workspace = createMockWorkspaceContext(rootDir);

      expect(
        workspace.isPathWithinWorkspace(`${rootDir}-sibling/file.txt`),
      ).toBe(false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // 【補足】ルート以外の追加ディレクトリ（additionalDirs）配下もワークスペース内と判定する。
  it('checks additional workspace directories', () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    const additionalDir = mkdtempSync(
      path.join(os.tmpdir(), 'qwen-workspace-'),
    );
    try {
      const workspace = createMockWorkspaceContext(rootDir, [additionalDir]);

      expect(
        workspace.isPathWithinWorkspace(
          path.join(additionalDir, 'missing.txt'),
        ),
      ).toBe(true);
    } finally {
      rmSync(additionalDir, { recursive: true, force: true });
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペースをシンボリックリンク（別名）で指定しても、実体パスで比較するので内側と判定できる。
  it('canonicalizes workspace aliases for containment checks', () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    const aliasDir = path.join(
      os.tmpdir(),
      `qwen-workspace-alias-${Date.now()}`,
    );
    symlinkSync(rootDir, aliasDir);

    try {
      const workspace = createMockWorkspaceContext(aliasDir);

      expect(
        workspace.isPathWithinWorkspace(path.join(rootDir, 'missing.txt')),
      ).toBe(true);
    } finally {
      rmSync(aliasDir, { recursive: true, force: true });
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // 【補足】リンク配下の存在しないパス同士（ghost/workspace と ghost/completely-different）を、
  // 解決の過程で同じものとして潰してしまわないことを確認する。
  it('does not collapse missing paths below a symlinked ancestor', () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    const aliasDir = path.join(
      os.tmpdir(),
      `qwen-workspace-alias-${Date.now()}`,
    );
    symlinkSync(rootDir, aliasDir);

    try {
      const workspaceRoot = path.join(aliasDir, 'ghost', 'workspace');
      const siblingPath = path.join(
        aliasDir,
        'ghost',
        'completely-different',
        'file.txt',
      );
      const workspace = createMockWorkspaceContext(workspaceRoot);

      expect(workspace.isPathWithinWorkspace(siblingPath)).toBe(false);
    } finally {
      rmSync(aliasDir, { recursive: true, force: true });
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // 【補足】リンク先が存在しない「壊れたリンク」は、どこを指すか確定できないので安全側に倒して外側（false）とする。
  it('rejects dangling leaf symlinks', () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    const danglingPath = path.join(rootDir, 'dangling');
    symlinkSync(path.join(rootDir, 'missing-target'), danglingPath);

    try {
      const workspace = createMockWorkspaceContext(rootDir);

      expect(workspace.isPathWithinWorkspace(danglingPath)).toBe(false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペース内に置かれた、外部ファイルを指すリンク（escape）は、実体が外なので false。
  // リンクを使ったワークスペース外への脱出（パストラバーサル）を防げているかの確認。
  it('resolves existing candidate paths before checking containment', () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-outside-'));
    const insidePath = path.join(rootDir, 'inside.txt');
    const outsidePath = path.join(outsideDir, 'outside.txt');
    const escapePath = path.join(rootDir, 'escape');
    writeFileSync(insidePath, 'inside');
    writeFileSync(outsidePath, 'outside');
    symlinkSync(outsidePath, escapePath);

    try {
      const workspace = createMockWorkspaceContext(rootDir);

      expect(workspace.isPathWithinWorkspace(insidePath)).toBe(true);
      expect(workspace.isPathWithinWorkspace(escapePath)).toBe(false);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // 【補足】自分自身を指す循環リンク（ELOOP エラーになる）を通るパスは false（例外にしない）。
  it('rejects paths through a symlink cycle', () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    const cyclePath = path.join(rootDir, 'cycle');
    symlinkSync('cycle', cyclePath);

    try {
      const workspace = createMockWorkspaceContext(rootDir);

      expect(
        workspace.isPathWithinWorkspace(path.join(cyclePath, 'file.txt')),
      ).toBe(false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペースのルートの 1 つが循環リンクで解決できなくても、他の有効なルートでの判定は続けられる。
  it('ignores an invalid workspace root when another root is valid', () => {
    const rootDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    const cyclePath = path.join(rootDir, 'cycle');
    const candidatePath = path.join(rootDir, 'inside.txt');
    symlinkSync('cycle', cyclePath);
    writeFileSync(candidatePath, 'inside');

    try {
      const workspace = createMockWorkspaceContext(cyclePath, [rootDir]);

      expect(workspace.isPathWithinWorkspace(candidatePath)).toBe(true);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
