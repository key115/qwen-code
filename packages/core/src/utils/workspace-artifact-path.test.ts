/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  resolveBoundWorkspaceRoot,
  toCanonicalWorkspaceArtifactPath,
} from './workspace-artifact-path.js';

// 【補足】このファイルの役割: workspace-artifact-path.ts の単体テスト。セッションの作業ディレクトリが
// git worktree（既定 `<repo>/.qwen/worktrees/<slug>`、または設定 worktree.root で指定したカスタム位置）の
// 場合でも、成果物（artifact）のパスを「元リポジトリ（バインドされたワークスペースルート）」基準の
// 相対 POSIX パスへ正規化できるかを検証する。record_artifact ツールや /export が使う値で、
// デーモン側のファイル解決と食い違うと成果物が開けなくなる。
//   - resolveBoundWorkspaceRoot(cwd, worktreeRoot?, repoRoot?): worktree なら元リポジトリのルートを返す
//   - toCanonicalWorkspaceArtifactPath(file, cwd, ...): ルート基準の相対パス（範囲外なら null）
// agent は通常のワークスペース、myWorktree はその既定位置の worktree を表すテスト用パス。

const agent = '/mnt/workspace/w/agent';
const myWorktree = `${agent}/.qwen/worktrees/my-feature`;

describe('resolveBoundWorkspaceRoot', () => {
  it('returns the directory unchanged for an ordinary session cwd', () => {
    expect(resolveBoundWorkspaceRoot(agent)).toBe(path.resolve(agent));
  });

  it('strips a .qwen/worktrees/<slug> suffix', () => {
    expect(resolveBoundWorkspaceRoot(myWorktree)).toBe(path.resolve(agent));
  });

  it('does not strip a nested path under the worktree', () => {
    const nested = `${myWorktree}/reports`;
    expect(resolveBoundWorkspaceRoot(nested)).toBe(path.resolve(nested));
  });

  // 【補足】リポジトリがファイルシステムのルート直下（例: '/' や 'C:\\'）にある境界ケース。
  // path.parse(...).root で OS ごとのルートを得るので Windows でも同じテストが動く。
  it('treats a worktree whose bound workspace is the filesystem root', () => {
    const worktree = path.join(
      path.parse(process.cwd()).root,
      '.qwen',
      'worktrees',
      'feature',
    );
    expect(resolveBoundWorkspaceRoot(worktree)).toBe(path.parse(worktree).root);
  });
  // 【補足】カスタムの worktree ルート（'.worktrees' や複数セグメントの 'tmp/wts'）も、repoRoot を
  // 基準にしていれば取り除けることを確認する。
  it('strips a configured custom worktree root suffix when anchored to repoRoot', () => {
    const customWorktree = `${agent}/.worktrees/my-feature`;
    expect(resolveBoundWorkspaceRoot(customWorktree, '.worktrees', agent)).toBe(
      path.resolve(agent),
    );
    const multiSegment = `${agent}/tmp/wts/my-feature`;
    expect(resolveBoundWorkspaceRoot(multiSegment, 'tmp/wts', agent)).toBe(
      path.resolve(agent),
    );
  });

  // 【補足】repoRoot の指定がない場合、たまたま 'worktrees' というディレクトリ名を含むだけの通常の
  // リポジトリを worktree と誤認し、より広い親ディレクトリをワークスペース扱い（権限の拡大）しないこと。
  it('does not widen a non-worktree repo matching a custom root segment (R1-6)', () => {
    const standaloneRepo = '/x/worktrees/repo';
    expect(resolveBoundWorkspaceRoot(standaloneRepo, 'worktrees')).toBe(
      path.resolve(standaloneRepo),
    );
    // Legacy .qwen/worktrees/<slug> must still strip to repo root, not `.qwen`,
    // even when worktree.root is configured as `worktrees`.
    //
    // 日本語
    // worktree.root が `worktrees` に設定されていても、従来の .qwen/worktrees/<slug> は
    // `.qwen` ではなくリポジトリのルートまで取り除かれなければならない。
    expect(resolveBoundWorkspaceRoot(myWorktree, 'worktrees')).toBe(
      path.resolve(agent),
    );
    // R2-4: a custom root that itself ends with `.qwen/worktrees` (e.g.
    // `sub/.qwen/worktrees`) must strip the full 3-segment root to `/repo`,
    // not stop at `/repo/sub`.
    //
    // 日本語
    // R2-4（レビュー指摘番号）: カスタムルート自体が `.qwen/worktrees` で終わる場合
    // （例: `sub/.qwen/worktrees`）、3 セグメント全体を取り除いて `/repo` にしなければならず、
    // `/repo/sub` で止まってはいけない。
    const nestedCustom = `${agent}/sub/.qwen/worktrees/my-feature`;
    expect(
      resolveBoundWorkspaceRoot(nestedCustom, 'sub/.qwen/worktrees', agent),
    ).toBe(path.resolve(agent));
    expect(
      toCanonicalWorkspaceArtifactPath(
        `${nestedCustom}/report.csv`,
        nestedCustom,
        'sub/.qwen/worktrees',
        agent,
      ),
    ).toBe('sub/.qwen/worktrees/my-feature/report.csv');
  });

  // 【補足】'../escape' のようにリポジトリ外を指す不正な設定値は無視し、cwd をそのまま使う（安全側）。
  it('does not strip a custom prefix when worktreeRoot is invalid', () => {
    const customWorktree = `${agent}/.worktrees/my-feature`;
    expect(resolveBoundWorkspaceRoot(customWorktree, '../escape', agent)).toBe(
      path.resolve(customWorktree),
    );
  });
});

describe('toCanonicalWorkspaceArtifactPath', () => {
  it('returns a posix path relative to an ordinary session root', () => {
    expect(
      toCanonicalWorkspaceArtifactPath(`${agent}/reports/summary.csv`, agent),
    ).toBe('reports/summary.csv');
  });

  it('anchors a worktree file at the bound workspace root', () => {
    expect(
      toCanonicalWorkspaceArtifactPath(`${myWorktree}/report.csv`, myWorktree),
    ).toBe('.qwen/worktrees/my-feature/report.csv');
    const customWorktree = `${agent}/.worktrees/my-feature`;
    expect(
      toCanonicalWorkspaceArtifactPath(
        `${customWorktree}/report.csv`,
        customWorktree,
        '.worktrees',
        agent,
      ),
    ).toBe('.worktrees/my-feature/report.csv');
  });

  // 【補足】ワークスペース外のファイルやルートそのものは成果物として扱えないため null を返す。
  it('returns null when the file is outside the bound workspace', () => {
    expect(
      toCanonicalWorkspaceArtifactPath('/tmp/outside.csv', agent),
    ).toBeNull();
  });

  it('returns null for the workspace root itself', () => {
    expect(toCanonicalWorkspaceArtifactPath(agent, agent)).toBeNull();
  });
});
