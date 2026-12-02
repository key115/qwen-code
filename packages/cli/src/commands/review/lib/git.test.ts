/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `releaseWorktree`'s I/O is pinned against real git in `git.integration.test.ts`.
// What is pinned here is the one outcome real git cannot produce on demand: the
// path was there, and we could NOT free it. That needs `rmSync` to hit EPERM or
// EBUSY, and nothing portable forces those — as root the permission lever is
// bypassed outright, under CI's unprivileged user it behaves differently, and a
// `node:fs` module mock does not reach the module under this suite's config. So
// the ruling is a pure function, and it is tested as one.
// releaseWorktree の入出力は git.integration.test.ts が実際の Git で確かめている。
// ここではオンデマンドで再現できない「パスはあったが解放できなかった」場合を扱う。
// rmSync の EPERM や EBUSY を環境に依存せず発生させる方法がなく、root と CI の一般ユーザーでは権限の挙動が違い、このスイートの設定では node:fs のモックも対象モジュールまで届かない。
// そのため結果の判定を純粋関数にして直接テストする。

import { describe, it, expect } from 'vitest';
import { worktreeReleaseResult } from './git.js';

describe('worktreeReleaseResult', () => {
  it('reports a path that was there and is gone now', () => {
    expect(worktreeReleaseResult(true, false)).toEqual({
      existed: true,
      freed: true,
      reason: undefined,
    });
  });

  it('reports nothing-to-do without inventing a reason', () => {
    // Nothing was there. Not a failure, so no reason — cleanup should stay quiet
    // rather than announce a removal it did not perform.
    // 元から何もなかった。
    // 失敗ではないので理由もない。
    // 削除していないものを削除したと表示せず、何も出力しない。
    expect(worktreeReleaseResult(false, false)).toEqual({
      existed: false,
      freed: false,
      reason: undefined,
    });
  });

  it('carries the rmSync error out when the path survived', () => {
    // The outcome a boolean return could not express, and the one that made
    // cleanup either lie ("Removed …") or go silent — both were shipped here and
    // caught in review. `existed && !freed` must arrive with the WHY attached:
    // someone has to delete this tree by hand.
    // 一つの真偽値では表現できなかった結果。
    // 従来は削除していないのに「Removed …」と表示するか、何も伝えないかで、どちらもレビューで判明した。
    // existed && !freed なら手作業での削除が必要になるので、原因も返す。
    const got = worktreeReleaseResult(
      true,
      true,
      new Error("EBUSY: resource busy or locked, rmdir '/w/wt'"),
    );
    expect(got).toMatchObject({ existed: true, freed: false });
    expect(got.reason).toContain('EBUSY');
  });

  it('names the situation when the path survived with no exception to quote', () => {
    // `rmSync` returned cleanly and the path is still there anyway. There is no
    // errno to hand over, but `reason` must not come back undefined — a silent
    // "still there" is exactly the failure mode being fixed.
    // rmSync がエラーなしで戻ってもパスが残った場合。
    // 渡せる errno はないが、reason は必須である。
    // 残っているのに何も説明しない動作を防ぐ。
    const got = worktreeReleaseResult(true, true);
    expect(got).toMatchObject({ existed: true, freed: false });
    expect(got.reason).toMatch(/still there/);
  });

  it('stringifies a non-Error throw rather than dropping it', () => {
    expect(worktreeReleaseResult(true, true, 'boom').reason).toBe('boom');
  });
});
