/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import nativeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claimWorktreeOwnership,
  inspectWorktreeOwnership,
  releaseWorktreeOwnership,
} from './worktree-owner-state.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: worktree-owner-state.ts の「旧形式 owner マーカーの移行」を検証する結合テスト。
// Hook 方式（git clone 等で作った checkout）の worktree では、どのセッションが所有者（owner）かを
// 以前は checkout 直下の .qwen-worktree.json に保存していた。現在は .git/qwen-worktree.json（Git 管理外の私的な場所）
// へ移す。claimWorktreeOwnership（worktreeSessionService.ts から呼ばれる）が、移行の途中で
// ファイル同期（fsync）・コピー・削除が失敗しても所有の証拠を失わず、再試行で回復できるかを確かめる。
// 【補足】戻り値 'owned' = 所有権を取得/確認できた、'unavailable' = 安全に判断できないので今回は諦める（データは保持）。
// 【補足】fs.promises のメソッドを spy した後に syncBuiltinESMExports() を呼ぶのは、ESM の名前付き import
// （import * as fs from 'node:fs/promises'）にも差し替えを反映させるため。CommonJS 側のオブジェクトを書き換えただけでは
// ESM 側のバインディングは古いままになる。afterEach でも元に戻した後に再同期している。
describe('legacy Hook owner migration', () => {
  let root: string;
  let checkout: string;
  let legacyPath: string;
  let privatePath: string;
  let contents: string;

  // 【補足】毎回、一時ディレクトリに空の Git リポジトリ（clone）を作り、旧形式の owner マーカーだけを置いた状態から始める。
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'owner-migration-')),
    );
    checkout = path.join(root, 'clone');
    execFileSync('git', ['init', '-q', checkout]);
    legacyPath = path.join(checkout, '.qwen-worktree.json');
    privatePath = path.join(checkout, '.git', 'qwen-worktree.json');
    contents = JSON.stringify({
      version: 1,
      ownerSessionId: 'owner',
      originalCwd: root,
    });
    await fs.writeFile(legacyPath, contents);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】読み取り専用で開いたハンドルの sync が EPERM で拒否されるプラットフォーム（Windows の FlushFileBuffers は
  // 書き込み権限が必要）でも、移行が成功すること。新しい場所に同じ内容が書かれ、旧マーカーが削除されているかを見る。
  it('migrates when the platform rejects syncing a read-only file handle', async () => {
    const open = nativeFs.promises.open;
    vi.spyOn(nativeFs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await Reflect.apply(open, nativeFs.promises, args);
      if (args[0] === privatePath && args[1] === 'r') {
        vi.spyOn(handle, 'sync').mockRejectedValue(
          Object.assign(new Error('read-only handle'), { code: 'EPERM' }),
        );
      }
      return handle;
    });
    syncBuiltinESMExports();

    expect(await claimWorktreeOwnership(checkout, 'owner', root)).toBe('owned');
    expect(await fs.readFile(privatePath, 'utf8')).toBe(contents);
    await expect(fs.stat(legacyPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】ファイルまたはディレクトリの sync 失敗時の扱いの表形式テスト:
  // - 実際の I/O エラー（EIO）→ 'unavailable'。旧マーカーは残して所有の証拠を失わない。
  // - ディレクトリの EINVAL（ディレクトリ fsync 非対応のマウント）→ 実害なしとみなして移行成功 'owned'。
  // ディレクトリのケースは Windows では対象外（Node のディレクトリハンドルで同等の保証ができないため）。
  // 最後にモックを外して再実行し、どの場合も 'owned' に回復できることを確認する。
  it.each([
    { target: 'file', code: 'EIO', expected: 'unavailable' },
    ...(process.platform === 'win32'
      ? []
      : [
          { target: 'directory', code: 'EIO', expected: 'unavailable' },
          { target: 'directory', code: 'EINVAL', expected: 'owned' },
        ]),
  ])(
    'handles $target sync $code without losing ownership evidence',
    async ({ target, code, expected }) => {
      const open = nativeFs.promises.open;
      vi.spyOn(nativeFs.promises, 'open').mockImplementation(
        async (...args) => {
          const handle = await Reflect.apply(open, nativeFs.promises, args);
          if (
            args[0] ===
            (target === 'file' ? privatePath : path.dirname(privatePath))
          ) {
            vi.spyOn(handle, 'sync').mockRejectedValue(
              Object.assign(new Error('injected sync failure'), { code }),
            );
          }
          return handle;
        },
      );
      syncBuiltinESMExports();

      expect(await claimWorktreeOwnership(checkout, 'owner', root)).toBe(
        expected,
      );
      if (expected === 'unavailable') {
        expect(await fs.readFile(legacyPath, 'utf8')).toBe(contents);
      } else {
        await expect(fs.stat(legacyPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
      expect(await fs.readFile(privatePath, 'utf8')).toBe(contents);
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      expect(await claimWorktreeOwnership(checkout, 'owner', root)).toBe(
        'owned',
      );
    },
  );

  // 【補足】ハードリンクが EXDEV（デバイスをまたぐ）で使えずコピーに切り替えた際、排他作成（'wx'）したファイルへの
  // 書き込みが途中で失敗したら、自分が作った中途半端なファイルだけを削除し、旧マーカーは残すこと。その後の再試行で成功する。
  it('cleans up only its own failed exclusive copy and permits retry', async () => {
    vi.spyOn(nativeFs.promises, 'link').mockRejectedValue(
      Object.assign(new Error('cross device'), { code: 'EXDEV' }),
    );
    const open = nativeFs.promises.open;
    vi.spyOn(nativeFs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await Reflect.apply(open, nativeFs.promises, args);
      if (args[0] === privatePath && args[1] === 'wx') {
        vi.spyOn(handle, 'writeFile').mockImplementation(async () => {
          await handle.write('{');
          throw Object.assign(new Error('partial write'), { code: 'EIO' });
        });
      }
      return handle;
    });
    syncBuiltinESMExports();

    expect(await claimWorktreeOwnership(checkout, 'owner', root)).toBe(
      'unavailable',
    );
    expect(await fs.readFile(legacyPath, 'utf8')).toBe(contents);
    await expect(fs.stat(privatePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    expect(await claimWorktreeOwnership(checkout, 'owner', root)).toBe('owned');
  });

  // 【補足】新しい場所に誰が作ったか分からない壊れたファイル（'{' だけ）が既にある場合、勝手に上書き・削除せず
  // 両方のファイルを残し、警告ログに 2 つのパスと修復（repair/recover）方法を含めること。
  it('preserves an unidentified truncated private owner and reports both recovery paths', async () => {
    await fs.writeFile(privatePath, '{');
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    expect(await claimWorktreeOwnership(checkout, 'owner', root)).toBe(
      'unavailable',
    );
    expect(await releaseWorktreeOwnership(checkout, 'owner')).toBe(false);
    expect(await fs.readFile(legacyPath, 'utf8')).toBe(contents);
    expect(await fs.readFile(privatePath, 'utf8')).toBe('{');
    const error = warn.mock.calls
      .flat()
      .find((value) => value instanceof Error);
    expect(String(error)).toContain(legacyPath);
    expect(String(error)).toContain(privatePath);
    expect(String(error)).toMatch(/repair|recover/i);
  });

  // 【補足】新しい場所への作成後に旧マーカーの削除が EACCES（ロック中など）で失敗した場合、内容が一致する 2 ファイルを
  // どちらも有効な証拠として保持し、inspect では 'owned-by-session' と判定されること。解放（release）も失敗して
  // 再試行を促す警告を出し、ロックが解けた後の再試行で両方とも削除されることを確認する。
  it('retains both matching owners when legacy removal fails and releases both after retry', async () => {
    const unlink = nativeFs.promises.unlink;
    vi.spyOn(nativeFs.promises, 'unlink').mockImplementation(async (file) => {
      if (file === legacyPath)
        throw Object.assign(new Error('file locked'), { code: 'EACCES' });
      return unlink(file);
    });
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    syncBuiltinESMExports();

    expect(await claimWorktreeOwnership(checkout, 'owner', root)).toBe(
      'unavailable',
    );
    expect(await inspectWorktreeOwnership(checkout, 'owner')).toBe(
      'owned-by-session',
    );
    warn.mockClear();
    expect(await releaseWorktreeOwnership(checkout, 'owner')).toBe(false);
    expect(await fs.readFile(legacyPath, 'utf8')).toBe(contents);
    expect(await fs.readFile(privatePath, 'utf8')).toBe(contents);
    const error = warn.mock.calls
      .flat()
      .find((value) => value instanceof Error);
    expect(String(error)).toContain(legacyPath);
    expect(String(error)).toContain(privatePath);
    expect(String(error)).toMatch(/retry/i);

    vi.restoreAllMocks();
    syncBuiltinESMExports();
    expect(await releaseWorktreeOwnership(checkout, 'owner')).toBe(true);
    await expect(fs.stat(legacyPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(privatePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
