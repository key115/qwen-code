/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: leaderPermissionBridge.ts（チームメンバーのツール承認要求を、リーダーの UI へ
// 転送するモジュール単位のシングルトン）の単体テスト。
// 同一プロセスで動くメンバーのツール実行が承認待ち (TOOL_WAITING_APPROVAL) になると、
// packages/core/src/agents/team/TeamManager.ts が forwardApproval() でリーダーへ渡し、リーダーの UI は
// 「[メンバー名] タイトル」のバッジ付き確認ダイアログを表示する。チーム削除時は
// packages/core/src/tools/team-delete.ts が unregisterLeader() で登録を解除する。
import { describe, it, expect, beforeEach } from 'vitest';
import {
  registerLeader,
  getLeader,
  unregisterLeader,
  forwardApproval,
  wrapConfirmWithBadge,
} from './leaderPermissionBridge.js';
import type {
  ForwardedApproval,
  LeaderApprovalCallbacks,
} from './leaderPermissionBridge.js';
import type { ToolCallConfirmationDetails } from '../../tools/tools.js';
import { ToolConfirmationOutcome } from '../../tools/tools.js';

// 【補足】ツール実行の確認ダイアログに渡す詳細情報 (ToolCallConfirmationDetails) の最小のダミー。
// onConfirm はユーザーが承認/拒否したときに呼ばれるコールバック。
function makeDetails(title = 'Confirm Edit'): ToolCallConfirmationDetails {
  return {
    type: 'info',
    title,
    prompt: 'Edit file.ts',
    onConfirm: async () => {},
  } as ToolCallConfirmationDetails;
}

describe('leaderPermissionBridge', () => {
  // 【補足】リーダー登録はモジュールレベルのグローバル状態なので、テスト間で漏れないよう毎回解除する。
  beforeEach(() => {
    unregisterLeader();
  });

  // 【補足】検証内容: 未登録の状態では getLeader() が null を返すこと。
  it('returns null when no leader is registered', () => {
    expect(getLeader()).toBeNull();
  });

  // 【補足】検証内容: 登録したコールバックオブジェクトがそのまま（同一参照で）取得できること。
  it('registers and returns leader callbacks', () => {
    const cb: LeaderApprovalCallbacks = {
      enqueueApproval: () => {},
    };
    registerLeader(cb);
    expect(getLeader()).toBe(cb);
  });

  // 【補足】検証内容: 登録解除後は再び null になること。
  it('unregisters leader', () => {
    registerLeader({ enqueueApproval: () => {} });
    unregisterLeader();
    expect(getLeader()).toBeNull();
  });

  // 【補足】検証内容: リーダー登録時は forwardApproval が true を返し、メンバー名・色・確認詳細を
  // リーダーの enqueueApproval に 1 件渡すこと。
  it('forwards approval when leader is registered', () => {
    const received: ForwardedApproval[] = [];
    registerLeader({
      enqueueApproval: (a) => received.push(a),
    });

    const details = makeDetails();
    const ok = forwardApproval('worker-1', '#ff0000', details);

    expect(ok).toBe(true);
    expect(received).toHaveLength(1);
    expect(received[0].teammateName).toBe('worker-1');
    expect(received[0].teammateColor).toBe('#ff0000');
    expect(received[0].details).toBe(details);
  });

  // 【補足】検証内容: リーダー未登録なら転送できず false を返すこと。呼び出し側はこの戻り値を見て、
  // 転送できなかった場合の扱い（メンバー側での処理）に切り替える。
  it('returns false when no leader is registered', () => {
    const ok = forwardApproval('worker-1', undefined, makeDetails());
    expect(ok).toBe(false);
  });
});

// 【補足】wrapConfirmWithBadge は、確認詳細のタイトルにメンバー名のバッジを付け、onConfirm を
// 指定の respond コールバックへ差し替えた新しいオブジェクトを作る。
describe('wrapConfirmWithBadge', () => {
  // 【補足】検証内容: タイトルが「[alice] Confirm Edit」のようにメンバー名で前置きされること。
  it('prefixes title with teammate name', () => {
    const original = makeDetails('Confirm Edit');
    const wrapped = wrapConfirmWithBadge(
      original,
      'alice',
      async () => {},
      '#00ff00',
    );
    expect(wrapped.title).toBe('[alice] Confirm Edit');
  });

  // 【補足】検証内容: ラップ後の onConfirm を呼ぶと、ユーザーの選択 (ProceedOnce 等) が respond コールバックに
  // そのまま渡ること。元の詳細から onConfirm を除いた型 (`Omit<..., 'onConfirm'>`) を入力にしている点に注目。
  // `Omit<T, K>` は型 T からプロパティ K を取り除いた型を作るユーティリティ型。
  it('routes onConfirm through the supplied respond callback', async () => {
    let respondedWith: ToolConfirmationOutcome | undefined;
    const original = {
      type: 'info' as const,
      title: 'Test',
      prompt: 'test',
    } as Omit<ToolCallConfirmationDetails, 'onConfirm'> & {
      type: ToolCallConfirmationDetails['type'];
    };

    const wrapped = wrapConfirmWithBadge(original, 'bob', async (outcome) => {
      respondedWith = outcome;
    });
    await wrapped.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect(respondedWith).toBe(ToolConfirmationOutcome.ProceedOnce);
  });
});
