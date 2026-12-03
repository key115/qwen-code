/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real filesystem. The bug this locks down lives in the kernel's path
// resolution, and a mocked `fs` would happily "pass" against a fiction —
// which is exactly how the lexically-inside form got through the first gate.
// 実際のファイルシステムを使う。
// この不具合はカーネルによるパス解決で現れ、fs をモックすると架空の挙動でも合格してしまう。
// 以前、文字列上は範囲内にあるパスが最初の検査を通ったのもそのため。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { containedWorktreeReader } from './worktree-reader.js';

// 【補足】このファイルの役割: worktree-reader.ts の containedWorktreeReader() の単体テスト。
// この関数は packages/cli/src/commands/review/fetch-pr.ts のスコープ拡張（widenScope）で、PR の差分に現れた
// import 先ファイルを読むのに使われる。PR 側が仕込んだシンボリックリンクや `..` で worktree 外のファイルを読ませたり、
// FIFO などで読み取りを止めたりできないことを、実ファイルシステム上で確認する。拒否はすべて例外ではなく null で表される。
// 各テストの前に一時ディレクトリ root の下に worktree（検査対象）と outside（範囲外）を作る。
// root は realpathSync で実パス化しておく（macOS の /tmp → /private/tmp のずれで比較が狂わないように）。

let root: string;
let wt: string;
let outside: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-reader-')));
  wt = join(root, 'worktree');
  outside = join(root, 'outside');
  mkdirSync(wt);
  mkdirSync(outside);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('containedWorktreeReader', () => {
  // 【補足】正常系: worktree 内の通常ファイルは内容がそのまま返ることを検証する。
  // containedWorktreeReader(wt) は「読み取り関数」を返すので、`(...)('a.ts')` と 2 段階で呼んでいる。
  it('reads an ordinary file inside the worktree', () => {
    writeFileSync(join(wt, 'a.ts'), "import './b.js';\n");
    expect(containedWorktreeReader(wt)('a.ts')).toBe("import './b.js';\n");
  });

  it('refuses a path whose ANCESTOR is a symlink out of the worktree', () => {
    // The bypass the final-component gate cannot see. `lnk` is ordinary git
    // content — a standard checkout materializes it — so the PR under review
    // plants it, and `lnk/victim` stays lexically inside the worktree while
    // the kernel resolves it outside. The reader's answer is content-derived
    // and reaches `scope.interaction` in the published report, so this is a
    // read of an arbitrary file AND a channel out.
    // パスの末尾要素だけを見る検査では見抜けない抜け道。`lnk` は普通の git コンテンツ（標準のチェックアウトで実体化される）
    // なので、レビュー対象の PR が仕込める。`lnk/victim` は文字列上は worktree 内に留まるが、カーネルは外側へ解決する。
    // 読み取り結果は内容由来の値として公開レポートの `scope.interaction` に届くので、これは任意ファイルの読み取りであり、
    // 同時に外部への情報経路でもある。
    // 【補足】worktree 外に CANARY（検知用の目印）ファイルを置き、途中要素がシンボリックリンクのパスと、末尾要素が
    // シンボリックリンクのパスの両方で null（拒否）になることを検証する。
    writeFileSync(join(outside, 'victim.ts'), 'CANARY\n');
    symlinkSync(outside, join(wt, 'lnk'));
    const read = containedWorktreeReader(wt);

    expect(read('lnk/victim.ts')).toBeNull();
    // …and the final-component form stays refused too.
    // パスの末尾要素に対するケースも従来どおり拒否する。
    symlinkSync(join(outside, 'victim.ts'), join(wt, 'direct.ts'));
    expect(read('direct.ts')).toBeNull();
  });

  // 【補足】`../outside/victim.ts` のように `..` で worktree の外へ出るパスを拒否することを検証する。
  it('refuses a path that climbs out with ..', () => {
    writeFileSync(join(outside, 'victim.ts'), 'CANARY\n');
    expect(
      containedWorktreeReader(wt)(join('..', 'outside', 'victim.ts')),
    ).toBeNull();
  });

  it('refuses anything that is not a regular file', () => {
    // A fifo would block the synchronous read forever and a device would grow
    // the buffer until SIGKILL — neither throws, so the lease is never freed.
    // FIFO は同期読み取りを際限なく待たせ、デバイスでは SIGKILL されるまでバッファが膨らみ得る。
    // いずれも例外にならず、リースは解放されない。
    // 【補足】テストでは FIFO の代わりにディレクトリと存在しないファイルで「通常ファイル以外は null」を確かめている
    // （FIFO を作ると実装が壊れていた場合にテスト自体が永久に止まるため、と【推測】）。
    mkdirSync(join(wt, 'adir'));
    const read = containedWorktreeReader(wt);
    expect(read('adir')).toBeNull();
    expect(read('missing.ts')).toBeNull();
  });

  // 【補足】worktree のルート自体が存在しない場合、どの読み取りも安全側（fail closed = 拒否）に倒れることを検証する。
  it('fails every read closed when the root itself does not resolve', () => {
    const read = containedWorktreeReader(join(root, 'no-such-worktree'));
    expect(read('a.ts')).toBeNull();
  });

  it('still reads through a symlinked worktree ROOT', () => {
    // Containment is against the root's OWN real location, so a worktree
    // reached through a symlink (a `/tmp` that is really `/private/tmp`, a
    // linked checkout) is not mistaken for an escape.
    // ツリー内かの判定にはルート自体の実パスを使う。
    // 実体が /private/tmp の /tmp やシンボリックリンク経由のチェックアウトでも、範囲外と誤認しない。
    writeFileSync(join(wt, 'a.ts'), 'inside\n');
    const alias = join(root, 'alias');
    symlinkSync(wt, alias);
    expect(containedWorktreeReader(alias)('a.ts')).toBe('inside\n');
  });
});
