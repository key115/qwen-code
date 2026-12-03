/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { approvalHoldFixtures } from '../test-utils/hosted-approval-hold.js';

// 【補足】このファイルの役割: E2E 用の障害注入フラグ QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL が
// 未設定のとき、承認待ちの保留（hold）が一切起きず、通常どおり承認フローが進むことを検証する。
// 本番では常に未設定なので、「フラグが無ければ本番動作に影響しない」ことの保証になる。
// 実装: packages/cli/src/serve/hosted-workspace-tool-turn.ts、
// フィクスチャ: packages/cli/src/test-utils/hosted-approval-hold.ts。
//
// 【補足】vi.hoisted() で import より前に環境変数を未設定（undefined）にする。
// 実行環境に値が残っていてもこのファイルでは確実に「未設定」として読み込まれる。
vi.hoisted(() => {
  vi.stubEnv('QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL', undefined);
});

// 【補足】検証内容: 承認待ちに入り、拒否（deny）するとツール結果に 'denied' を含むエラーが返る。
// 保留メッセージは 0 回、ワークスペース準備（prepare）も呼ばれない（拒否されたので実行しない）。
it('continues through approval when the hold env is unset', async () => {
  const fixture = await approvalHoldFixtures()();
  const outcome = fixture.run();
  await fixture.deny();
  await vi.waitFor(() => expect(outcome.settled).toBe(true), {
    timeout: 10_000,
  });
  expect(outcome.error).toBeUndefined();
  expect(outcome.parts?.[0].functionResponse?.response?.['error']).toContain(
    'denied',
  );
  expect(fixture.holds()).toBe(0);
  expect(fixture.prepare).not.toHaveBeenCalled();
});
