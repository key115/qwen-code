/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { approvalHoldFixtures } from '../test-utils/hosted-approval-hold.js';

// 【補足】このファイルの役割: E2E 用の障害注入フラグ QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL による
// 「承認待ちの保留（hold）」が、永続待機のコミット（commitDurableWait）の最中に既に中断（abort）
// されていたケースでも正しく解放されることを検証する。
// 保留の実装は packages/cli/src/serve/hosted-workspace-tool-turn.ts（holdPendingSiblingSession）、
// フィクスチャは packages/cli/src/test-utils/hosted-approval-hold.ts。
// 環境変数はモジュール読み込み時に 1 回だけ読まれるため、vi.hoisted() で import より前に設定し、
// 「設定あり / 未設定」などの条件ごとにテストファイルを分けている。
//
// 【補足】vi.hoisted() 内の処理は import 文より先に実行される（Vitest がファイル先頭へ巻き上げる）。
// ここでは保留対象のセッション ID をフィクスチャ既定値 'approval-hold-session' に合わせる。
vi.hoisted(() => {
  vi.stubEnv('QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL', 'approval-hold-session');
});

// 【補足】検証内容: commitDurableWait の完了直後に理由なし（abort(null)）で中断した場合、
//   1. 保留は 1 回だけ発生する（holds() === 1）。
//   2. 理由が null なので実装側の既定値 new Error('aborted') が cause としてエラーに包まれる。
//   3. 保留中に中断されたため、実際の承認待ち（wait）にもワークスペース準備（prepare）にも進まない。
// 中断済みのシグナルで保留に入ってもキャンセル不能にならない（永久に止まらない）ことの確認。
it('releases a hold already aborted during its durable commit without a reason', async () => {
  const fixture = await approvalHoldFixtures()();
  // 【補足】本物の commitDurableWait を呼んだ後に abort する差し替えを 1 回だけ仕込む。
  // こうすると「保留判定の時点で signal.aborted が既に true」という状況を再現できる。
  const commit = fixture.harness.commitDurableWait.bind(fixture.harness);
  vi.spyOn(fixture.harness, 'commitDurableWait').mockImplementationOnce(
    async (...args) => {
      const boundary = await commit(...args);
      fixture.controller.abort(null);
      return boundary;
    },
  );
  const outcome = fixture.run();
  await vi.waitFor(() => expect(outcome.settled).toBe(true), {
    timeout: 10_000,
  });
  expect(fixture.holds()).toBe(1);
  expect(outcome.error).toBeInstanceOf(Error);
  expect((outcome.error as Error).cause).toEqual(new Error('aborted'));
  expect(fixture.wait).not.toHaveBeenCalled();
  expect(fixture.prepare).not.toHaveBeenCalled();
});
