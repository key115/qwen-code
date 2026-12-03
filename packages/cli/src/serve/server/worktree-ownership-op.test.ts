/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktree 所有権ロックのキー導出規則が、呼び出し元ごとにずれていないかを
// 検証するテスト。リストア（session-restore.ts の ownershipLockKeyForWorktree）と
// 孤児クリーンアップ（worktree-orphan-cleanup.ts の canonicalPath）のキー導出関数を、
// テスト用エクスポート（〜ForTesting）経由で直接呼び出し、JS 版 `fs.realpathSync` と同じ結果になるかを確かめる。
// ロック本体は worktree-ownership-op.ts の acquireWorktreeOwnershipOp()。キーが一致しないと
// 同じチェックアウトへの操作が互いに排他されなくなるため、この一致を固定（pin）する必要がある。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ownershipLockKeyForWorktreeForTesting as restoreKey } from './session-restore.js';
import { canonicalPathForTesting as cleanupKey } from './worktree-orphan-cleanup.js';

// The rule stated in `server/worktree-ownership-op.ts`: every caller derives
// the lock key as JS `fs.realpathSync` of the recorded worktree path; the
// restore and the cleanup fall back to the raw path, and the reset refuses
// a checkout that does not resolve. Derivations that drift apart stop
// excluding each other on one checkout. The reset derives its key inline in
// `resolveWorktreeOwnershipTarget`; the `fs.realpathSync` assertions below
// restate that rule rather than run it. The `..` route-level cases in
// `routes/session-worktree-reset.test.ts` run the reset's and the restore's
// inline derivations.
//
// 日本語
// `server/worktree-ownership-op.ts` に書かれた規則: すべての呼び出し元は、記録された worktree パスに対する
// JS 版 `fs.realpathSync` でロックキーを導出する。リストアとクリーンアップは（解決できなければ）生のパスに
// フォールバックし、リセットは解決できないチェックアウトを拒否する。導出方法が互いにずれると、
// 1 つのチェックアウトに対して互いを排他しなくなる。リセットはキーを `resolveWorktreeOwnershipTarget` の中で
// インラインに導出しているので、以下の `fs.realpathSync` のアサーションはその規則を実行するのではなく
// 「言い直している」だけである。`..` を含むルートレベルのケースは
// `routes/session-worktree-reset.test.ts` にあり、そちらでリセットとリストアのインライン導出を実際に動かす。
describe('worktree ownership lock key', () => {
  let root: string;
  let checkout: string;

  // 【補足】一時ディレクトリ自体も realpath で正規化しておく（macOS の /var → /private/var のような
  // シンボリックリンクがあると、期待値の checkout パスと実際の解決結果がずれてしまうため）。
  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-lock-key-')),
    );
    checkout = path.join(root, 'checkout');
    fs.mkdirSync(checkout);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 【補足】すでに正規化済みのパスなら、3 つの導出方法すべてがそのままのパスを返すこと。
  it('is the checkout path itself for a canonical path', () => {
    expect(restoreKey(checkout)).toBe(checkout);
    expect(cleanupKey(checkout)).toBe(checkout);
    expect(fs.realpathSync(checkout)).toBe(checkout);
  });

  // 【補足】シンボリックリンク経由で記録されたパスは、リンク先の実体パスに解決されること
  // （リセットと同じ挙動）。Windows ではディレクトリリンクに 'junction' を使う（管理者権限が不要なため）。
  it('resolves a path recorded through a symlink, as the reset does', () => {
    const link = path.join(root, 'link');
    fs.symlinkSync(
      checkout,
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    expect(restoreKey(link)).toBe(checkout);
    expect(cleanupKey(link)).toBe(checkout);
    expect(fs.realpathSync(link)).toBe(checkout);
  });

  it('resolves a `..` segment before walking the path, as JS realpathSync does', () => {
    // On POSIX, `fs.realpathSync.native` and `fs.promises.realpath` walk
    // the missing `nowhere` on disk and fail, so they would fall back to the
    // raw spelling; the JS implementation reaches the checkout. Win32 path
    // normalisation folds `..` first, so all three agree there.
    //
    // 日本語
    // POSIX では `fs.realpathSync.native` と `fs.promises.realpath` は存在しない `nowhere` をディスク上で
    // 辿ろうとして失敗するため、生の表記にフォールバックしてしまう。一方 JS 実装はチェックアウトに到達する。
    // Win32 のパス正規化は先に `..` を畳み込むので、そこでは 3 つとも一致する。
    // 【補足】つまり「JS 版 realpathSync を使う」という規則が `.native` 等と結果を分ける具体例。
    const spelled = [root, 'nowhere', '..', 'checkout'].join(path.sep);

    expect(restoreKey(spelled)).toBe(checkout);
    expect(cleanupKey(spelled)).toBe(checkout);
    expect(fs.realpathSync(spelled)).toBe(checkout);
  });

  it('falls back to the raw path for a checkout that does not resolve', () => {
    // Spelled with a `..` segment, so normalising it would change the key.
    // `..` セグメントを含む表記にしているので、もし正規化（normalize）してしまうとキーが変わる
    // （＝生のパスがそのまま使われていることを確かめられる）。
    const missing = [root, 'nowhere', '..', 'missing'].join(path.sep);

    expect(restoreKey(missing)).toBe(missing);
    expect(cleanupKey(missing)).toBe(missing);
    // The reset refuses such a checkout instead of locking it.
    // リセットはこのようなチェックアウトをロックせず拒否する（realpathSync が例外を投げる）。
    expect(() => fs.realpathSync(missing)).toThrow();
  });
});
