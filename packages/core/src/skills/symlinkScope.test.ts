/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skills/symlinkScope.ts の validateSymlinkTarget() の単体テスト。
// この関数はスキルディレクトリ内のシンボリックリンクが「有効なディレクトリを指しているか」を判定し、
// skills/skill-load.ts（スキル読み込み）と skills/skill-manager.ts（スキル一覧の走査）の両方から呼ばれる。
// 戻り値は `{ ok: true, realPath }` か `{ ok: false, reason }` の判別可能ユニオン（discriminated union）で、
// テスト内の `if (result.ok)` は TypeScript の型の絞り込み（narrowing）のため（Java の instanceof 分岐に近い）。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import { validateSymlinkTarget } from './symlinkScope.js';

vi.mock('fs/promises');

// 【補足】fs/promises をモジュールごとモック化し、realpath / stat の結果をテストごとに差し替える。
// 実ファイルを作らずに「壊れたリンク」「権限エラー」などを再現するため。
describe('validateSymlinkTarget', () => {
  // 【補足】clearAllMocks は呼び出し履歴のリセット、restoreAllMocks はスパイを元の実装へ戻す。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts a target that resolves to a directory', async () => {
    vi.mocked(fs.realpath).mockResolvedValue('/some/where/foo');
    // 【補足】stat の戻り値は isDirectory() だけ持つ偽オブジェクト。`as Awaited<ReturnType<...>>` は
    // 型チェックを通すためのキャスト（実行時には影響しない）。
    vi.mocked(fs.stat).mockResolvedValue({
      isDirectory: () => true,
    } as Awaited<ReturnType<typeof fs.stat>>);

    const result = await validateSymlinkTarget('/base/skills/link');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.realPath).toBe('/some/where/foo');
    }
  });

  it('accepts a target that resolves outside the skills directory', async () => {
    // Cross-directory symlinks are the supported user workflow: a
    // separate skills repo on disk, with subsets symlinked into
    // `~/.qwen/skills/`. The helper must not reject these.
    //
    // 日本語
    // ディレクトリをまたぐシンボリックリンクは公式にサポートされた使い方である: ディスク上の別のスキル
    // リポジトリから一部を `~/.qwen/skills/` にリンクする。このヘルパーはそれらを拒否してはならない。
    // 【補足】そのため validateSymlinkTarget は「リンク先がどこか」ではなく「実在するディレクトリか」だけを見る。
    vi.mocked(fs.realpath).mockResolvedValue(
      '/Users/me/projects/skills-repo/skills/auto-pr',
    );
    vi.mocked(fs.stat).mockResolvedValue({
      isDirectory: () => true,
    } as Awaited<ReturnType<typeof fs.stat>>);

    const result = await validateSymlinkTarget(
      '/Users/me/.qwen/skills/auto-pr',
    );
    expect(result.ok).toBe(true);
  });

  it('rejects when realpath fails (broken symlink)', async () => {
    // 【補足】realpath が失敗＝リンク先が存在しない（dangling link）。reason は 'invalid'。
    vi.mocked(fs.realpath).mockRejectedValue(new Error('ENOENT'));

    const result = await validateSymlinkTarget('/base/skills/dangling');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('invalid');
    }
  });

  it('rejects when target exists but is a file, not a directory', async () => {
    // 【補足】ファイルを指すリンクはスキル（ディレクトリ単位）として扱えないので 'not-directory'。
    vi.mocked(fs.realpath).mockResolvedValue('/base/skills/file');
    vi.mocked(fs.stat).mockResolvedValue({
      isDirectory: () => false,
    } as Awaited<ReturnType<typeof fs.stat>>);

    const result = await validateSymlinkTarget('/base/skills/link');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('not-directory');
    }
  });

  it('rejects when stat fails after realpath succeeds (race / permission)', async () => {
    // 【補足】realpath 成功後に stat が失敗する競合状態（race）や権限不足でも、例外を投げず 'invalid' を返すこと。
    vi.mocked(fs.realpath).mockResolvedValue('/base/skills/foo');
    vi.mocked(fs.stat).mockRejectedValue(new Error('EACCES'));

    const result = await validateSymlinkTarget('/base/skills/link');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('invalid');
    }
  });
});
