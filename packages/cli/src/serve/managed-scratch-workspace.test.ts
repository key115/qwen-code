/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-scratch-workspace.ts（`qwen serve` が管理する使い捨て作業ディレクトリ
// 「スクラッチワークスペース」のルート受け入れと子ディレクトリ作成）の単体テスト。
// 本体は run-qwen-serve.ts の起動処理（prepareManagedScratchRoot）と
// routes/workspace-management.ts（createManagedScratchDirectory）から使われる。
// 検証の観点: (1) ワークスペースとスクラッチルートの入れ子禁止、(2) 子ディレクトリが所有者専用権限で
// 一意に作られること、(3) シンボリックリンク・他者書き込み可能・inode 不明なルートの拒否、
// (4) 受け入れ後にルートが差し替えられたら fail-closed（安全側で失敗）すること。

import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
} from 'node:fs/promises';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createManagedScratchDirectory,
  isManagedScratchChild,
  isScratchRootCompatible,
  prepareManagedScratchRoot,
} from './managed-scratch-workspace.js';

// Lets a test pose as a volume that exposes no inode numbers: lstatSync
// reports ino 0 while enabled, everything else delegates to the real thing.
// テストで「inode 番号を公開しないボリューム」を装うためのフラグ。有効な間は lstatSync が
// ino 0 を報告し、それ以外はすべて本物の実装に委譲する。
// 【補足】vi.hoisted() は vi.mock() のファクトリーより先に評価される値を作る仕組み。vi.mock() は
// ファイル先頭へ巻き上げ（hoist）られるため、通常の const はファクトリー内から参照できない。
const inoZeroVolume = vi.hoisted(() => ({ enabled: false }));

// 【補足】node:fs モジュールをモックし、lstatSync だけを差し替える（名前付き export と default export の
// 両方）。importOriginal() で本物のモジュールを取得し、その他の関数はそのまま使う部分モック。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((filePath: string) => {
    const stats = actual.lstatSync(filePath);
    if (inoZeroVolume.enabled) stats.ino = 0;
    return stats;
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync, default: { ...actual, lstatSync } };
});

// 【補足】テストで作った一時ディレクトリを記録し、afterEach で削除する。
const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(
    cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('managed scratch workspace boundary', () => {
  // 【補足】isScratchRootCompatible(ワークスペース, スクラッチルート) の判定表: ルートと無関係な場所、
  // またはルート直下の scratch-* ディレクトリのみ許可。ルート自身、ルートを含む祖先（/）、
  // ルート配下の scratch-* 以外、scratch-* のさらに下の階層は拒否する。
  it('accepts only disjoint workspaces and scratch-* direct children', () => {
    expect(isScratchRootCompatible('/work/project', '/managed')).toBe(true);
    expect(isScratchRootCompatible('/managed/scratch-Ab3', '/managed')).toBe(
      true,
    );
    expect(isScratchRootCompatible('/managed', '/managed')).toBe(false);
    expect(isScratchRootCompatible('/', '/managed')).toBe(false);
    expect(isScratchRootCompatible('/managed/project', '/managed')).toBe(false);
    expect(
      isScratchRootCompatible('/managed/scratch-Ab3/nested', '/managed'),
    ).toBe(false);
  });

  // 【補足】作成した子がルート直下のスクラッチ子として認識され、ディレクトリであり、
  // グループ/その他のパーミッションビットが 0（所有者専用 0o700 相当）であることを検証。
  // realpathSync.native(tmpdir()) は macOS の /var → /private/var のようなリンクを解決した実パス。
  it('creates a private direct child and revalidates the root identity', async () => {
    const parent = await mkdtemp(join(realpathSync.native(tmpdir()), 'qws-'));
    cleanup.push(parent);
    const root = prepareManagedScratchRoot(join(parent, 'root'), [
      join(parent, 'workspace'),
    ]);

    const child = await createManagedScratchDirectory(root);

    expect(isManagedScratchChild(child, root.canonicalRoot)).toBe(true);
    const childStats = await lstat(child);
    expect(childStats.isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(childStats.mode & 0o077).toBe(0);
    }
  });

  // 【補足】同じルートパスを別々に受け入れた 2 つのハンドル（複数デーモン相当）から同時に作成しても、
  // 名前が衝突せず別ディレクトリになることを検証（mkdtemp のランダム接尾辞による）。
  it('creates unique children for independent daemon root handles', async () => {
    const parent = await mkdtemp(join(realpathSync.native(tmpdir()), 'qws-'));
    cleanup.push(parent);
    const rootPath = join(parent, 'root');
    const firstDaemonRoot = prepareManagedScratchRoot(rootPath, []);
    const secondDaemonRoot = prepareManagedScratchRoot(rootPath, []);

    const [first, second] = await Promise.all([
      createManagedScratchDirectory(firstDaemonRoot),
      createManagedScratchDirectory(secondDaemonRoot),
    ]);

    expect(first).not.toBe(second);
    expect(isManagedScratchChild(first, firstDaemonRoot.canonicalRoot)).toBe(
      true,
    );
    expect(isManagedScratchChild(second, secondDaemonRoot.canonicalRoot)).toBe(
      true,
    );
  });

  // 【補足】ルートがシンボリックリンクなら拒否（リンク差し替え攻撃の防止）、他者に書き込み権限
  // （0o722）があるルートも拒否することを検証。Windows では POSIX パーミッションが無いためスキップ。
  it('rejects symlink and writable roots', async () => {
    if (process.platform === 'win32') return;
    const parent = await mkdtemp(join(realpathSync.native(tmpdir()), 'qws-'));
    cleanup.push(parent);
    const target = join(parent, 'target');
    await mkdir(target, { mode: 0o700 });
    await symlink(target, join(parent, 'link'));
    expect(() => prepareManagedScratchRoot(join(parent, 'link'), [])).toThrow(
      /non-symlink/,
    );

    await chmod(target, 0o722);
    expect(() => prepareManagedScratchRoot(target, [])).toThrow(
      /only to its owner/,
    );
  });

  // 【補足】起動時ワークスペース（parent）の配下にスクラッチルートを置こうとすると入れ子になるため拒否。
  it('rejects a root that conflicts with a startup workspace', async () => {
    const parent = await mkdtemp(join(realpathSync.native(tmpdir()), 'qws-'));
    cleanup.push(parent);
    const root = join(parent, 'root');
    expect(() => prepareManagedScratchRoot(root, [parent])).toThrow(
      /conflicts/,
    );
  });

  it('rejects a root whose identity cannot be inode-verified', async () => {
    // Volumes that expose no inode numbers (FAT/exFAT, some SMB mounts)
    // cannot identity-pin the root, so a later same-path replacement would
    // be indistinguishable — acceptance itself must fail closed there.
    // inode 番号を公開しないボリューム（FAT/exFAT、一部の SMB マウント）ではルートの同一性を
    // 固定できず、後で同じパスに差し替えられても区別できない。そのため、そうした環境では
    // 受け入れ自体を fail-closed（安全側で失敗）させなければならない。
    // 【補足】上のモック（inoZeroVolume）を一時的に有効化して ino 0 を再現している。
    const parent = await mkdtemp(join(realpathSync.native(tmpdir()), 'qws-'));
    cleanup.push(parent);
    const rootPath = join(parent, 'root');
    await mkdir(rootPath, { mode: 0o700 });
    inoZeroVolume.enabled = true;
    try {
      expect(() => prepareManagedScratchRoot(rootPath, [])).toThrow(
        /cannot be verified/,
      );
    } finally {
      inoZeroVolume.enabled = false;
    }
  });

  // 【補足】受け入れ後にルートを rename で退避し、同じパスに新しいディレクトリを作る（差し替え攻撃の再現）。
  // その後の子作成が「identity changed」で失敗することを検証する。
  it('fails closed if the accepted root is replaced', async () => {
    const parent = await mkdtemp(join(realpathSync.native(tmpdir()), 'qws-'));
    cleanup.push(parent);
    const rootPath = join(parent, 'root');
    await mkdir(rootPath, { mode: 0o700 });
    if (Number(lstatSync(rootPath).ino) === 0) {
      // On a volume that exposes no inode numbers the root cannot be
      // identity-pinned, so acceptance fails closed before any swap can be
      // staged — assert that rejection instead.
      // inode 番号を公開しないボリュームではルートの同一性を固定できないため、差し替えを
      // 仕込む前の受け入れ段階で fail-closed する。その場合は代わりにその拒否を検証する。
      expect(() => prepareManagedScratchRoot(rootPath, [])).toThrow(
        /cannot be verified/,
      );
    } else {
      const root = prepareManagedScratchRoot(rootPath, []);
      await rename(rootPath, join(parent, 'old-root'));
      await mkdir(rootPath, { mode: 0o700 });
      await expect(createManagedScratchDirectory(root)).rejects.toThrow(
        /identity changed/,
      );
    }
  });
});
