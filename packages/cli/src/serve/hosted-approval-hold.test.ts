/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { approvalHoldFixtures } from '../test-utils/hosted-approval-hold.js';

// 【補足】このファイルの役割: E2E 用の障害注入フラグ QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL を
// 設定したときの「承認待ちの保留（hold）」の基本動作を検証する。
// 保留はクラッシュ復旧の E2E テストで「承認待ちの途中でプロセスを落とす」ために使われる仕組み
// （実装: packages/cli/src/serve/hosted-workspace-tool-turn.ts、
//  フィクスチャ: packages/cli/src/test-utils/hosted-approval-hold.ts）。
//
// 【補足】vi.hoisted() で import より前に、保留対象のセッション ID を設定する。
vi.hoisted(() => {
  vi.stubEnv('QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL', 'approval-hold-session');
});

// 【補足】検証内容（3 段階）:
//   1. 対象外のセッション（'other-session'）は保留されず、通常どおり拒否まで進む。
//   2. 対象セッションは永続待機のコミット後に保留され、承認待ち（wait）に入らず止まる。
//      abort(reason) すると、その reason を cause に持つエラーで終了する。
//   3. 保留は「プロセスごとに 1 回だけ」発火するラッチなので、同じ ID の次のセッションでは
//      2 件の承認とも通常どおり処理され、保留回数は 1 のまま増えない。
it('holds only the matching Session once and releases on abort with its reason', async () => {
  const create = approvalHoldFixtures();
  const other = await create('other-session');
  const ordinary = other.run();
  await other.deny();
  await vi.waitFor(() => expect(ordinary.settled).toBe(true), {
    timeout: 10_000,
  });
  expect(ordinary.error).toBeUndefined();
  expect(ordinary.parts?.[0].functionResponse?.response?.['error']).toContain(
    'denied',
  );
  expect(other.holds()).toBe(0);

  // 【補足】ここからが保留対象のセッション。commitDurableWait は保留の直前に必ず呼ばれる。
  const fixture = await create();
  const committed = vi.spyOn(fixture.harness, 'commitDurableWait');
  const outcome = fixture.run();
  await vi.waitFor(() => expect(fixture.holds()).toBe(1), { timeout: 10_000 });
  expect(committed).toHaveBeenCalledOnce();
  expect(fixture.wait).not.toHaveBeenCalled();
  expect(outcome.settled).toBe(false);
  const reason = new Error('cancel held approval');
  fixture.controller.abort(reason);
  await vi.waitFor(() => expect(outcome.settled).toBe(true), {
    timeout: 10_000,
  });
  expect(outcome.error).toBeInstanceOf(Error);
  // execute() wraps an ask failure for recovery while preserving its cause.
  // execute() は承認問い合わせの失敗を回復用のエラーで包むが、元の原因（cause）は保持する。
  expect((outcome.error as Error).cause).toBe(reason);

  // 【補足】ラッチが既に発火済みなので、同じセッション ID でも 2 回目以降は保留されない。
  const next = await create();
  const repeated = next.run(2);
  await next.deny(2);
  await vi.waitFor(() => expect(repeated.settled).toBe(true), {
    timeout: 10_000,
  });
  expect(repeated.error).toBeUndefined();
  expect(
    repeated.parts?.map((part) => part.functionResponse?.response?.['error']),
  ).toEqual([
    expect.stringContaining('denied'),
    expect.stringContaining('denied'),
  ]);
  expect(next.holds()).toBe(1);
  expect(next.prepare).not.toHaveBeenCalled();
}, 60_000);
