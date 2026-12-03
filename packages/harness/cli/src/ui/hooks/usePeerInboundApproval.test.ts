/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import type { HeldApprovalRequest } from '@qwen-code/core';
import { PeerInboundApprovalChoice } from '../components/PeerInboundApprovalDialog.js';
import { usePeerInboundApproval } from './usePeerInboundApproval.js';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: usePeerInboundApproval.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// 別の Qwen Code セッション（ピア / peer）から届き、受信ゲート（inbound gate）で保留されたメッセージについて、
// TUI に承認ダイアログを出し、承認（approve）・拒否（deny）・期限切れ（expire）・取り下げを正しく扱うかを検証する。
// テスト名の [AC13] [RA8] などは、設計書の受け入れ条件（Acceptance Criteria）やレビュー指摘の番号と思われる【推測】。

// 【補足】core 側のゲート API をすべてモックにする。vi.hoisted で vi.mock より先に生成し、
// 各テストから mocks.xxx として呼び出し履歴の確認や戻り値の変更ができるようにしている。
// - setHeldMessageListener: フックがリスナー（保留メッセージ到着時のコールバック）を登録する関数
// - resolveHeldMessage: ユーザーの判断（approve/deny/expire）をゲートへ返す関数
// - withdrawHeldMessageClaim: 「このダイアログで確認を引き受けた」状態を返上する関数

const mocks = vi.hoisted(() => ({
  isCrossSessionMessagingEnabled: vi.fn(() => true),
  setHeldMessageListener: vi.fn(),
  resolveHeldMessage: vi.fn(),
  withdrawHeldMessageClaim: vi.fn(() => true),
  isKnownPeerAddress: vi.fn(async () => false),
}));

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return { ...actual, ...mocks };
});

// 【補足】期限（タイムアウト）解決に使う設定。中身は空なので既定の期限（テストから 300 秒と読み取れる）が使われる。
const settings = {
  user: { path: '/home/dev/.qwen/settings.json', settings: {} },
  project: { path: '/repo/.qwen/settings.json', settings: {} },
  local: { path: '/repo/.qwen/settings.local.json', settings: {} },
  flag: { path: '/tmp/flag.json', settings: {} },
} as unknown as LoadedSettings;

/** The listener the hook registered with the gate. */
// フックがゲートに登録したリスナーです。
// 【補足】setHeldMessageListener のモック呼び出し履歴から、最後に登録された（undefined でない）リスナーを取り出す。
// テストはこのリスナーを直接呼ぶことで「ゲートが保留メッセージを通知した」状況を再現する。
function registeredListener(): (request: HeldApprovalRequest) => boolean {
  const calls = mocks.setHeldMessageListener.mock.calls;
  const listener = calls.map(([fn]) => fn).filter(Boolean).at(-1);
  if (!listener) throw new Error('no listener registered');
  return listener as (request: HeldApprovalRequest) => boolean;
}

// 【補足】保留メッセージの通知（HeldApprovalRequest）を作るテストデータ生成関数。
// AbortController を一緒に返すので、controller.abort() で「ゲート側が要求を取り下げた」ことを再現できる。
// knownPeer はレジストリに登録済みの既知の送信元かどうか。
function heldRequest(
  id: string,
  controller = new AbortController(),
  knownPeer = false,
) {
  return {
    request: {
      id,
      cause: 'no-mode-asserted' as const,
      knownPeer,
      heldCount: 1,
      summary: {
        preview: `preview ${id}`,
        body: `body ${id}`,
        truncated: false,
        attachmentCount: 0,
        claimedAddress: 'uds:/tmp/peer.sock',
      },
      signal: controller.signal,
    },
    controller,
  };
}

describe('usePeerInboundApproval', () => {
  // 【補足】期限切れを検証するためフェイクタイマーを使い、モックの呼び出し履歴と既定の戻り値を毎回リセットする。
  beforeEach(() => {
    vi.useFakeTimers();
    for (const mock of Object.values(mocks)) mock.mockClear();
    mocks.isCrossSessionMessagingEnabled.mockReturnValue(true);
    mocks.isKnownPeerAddress.mockResolvedValue(false);
  });

  afterEach(() => vi.useRealTimers());

  // 【補足】リスナーに保留メッセージが届くと、ダイアログ表示用の状態（peerInboundApprovalRequest）が立つこと。
  it('raises a request for a held message', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    const { request } = heldRequest('abc');

    act(() => registeredListener()(request));

    expect(result.current.peerInboundApprovalRequest?.id).toBe('abc');
    expect(result.current.peerInboundApprovalRequest?.summary.body).toBe(
      'body abc',
    );
  });

  // [AC13] The queue holds up to 100; prompting is capped at one so a chatty
  // peer cannot produce a stack of dialogs to dismiss.
  // [AC13] キューは最大100件を保持します。
  // 頻繁に送信するピアからダイアログが次々に出ないよう、確認は同時に1件までに制限します。
  it('declines a second request while one is open', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    let firstAsked = false;
    let secondAsked = true;
    act(() => {
      firstAsked = registeredListener()(heldRequest('first').request);
    });
    act(() => {
      secondAsked = registeredListener()(heldRequest('second').request);
    });

    // The refusal is the return value: an entry nobody is being asked about
    // must stay releasable rather than pinned by a question that never opened.
    // 受け付けなかったことは戻り値で伝えます。
    // 確認が表示されなかった項目は、存在しない確認に拘束されず、引き続き解放できる必要があります。
    expect(firstAsked).toBe(true);
    expect(secondAsked).toBe(false);
    expect(result.current.peerInboundApprovalRequest?.id).toBe('first');
  });

  // 【補足】1 件目に回答した後は、次の保留メッセージを引き受けられる（true を返す）こと。
  it('accepts a new request once the first is answered', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    act(() => registeredListener()(heldRequest('first').request));
    act(() =>
      result.current.handlePeerInboundApproval({
        choice: PeerInboundApprovalChoice.APPROVE,
      }),
    );
    let asked = false;
    act(() => {
      asked = registeredListener()(heldRequest('second').request);
    });

    expect(result.current.peerInboundApprovalRequest?.id).toBe('second');
    expect(asked).toBe(true);
  });

  // 【補足】承認・拒否の選択が resolveHeldMessage に正しく伝わり、回答後はダイアログが閉じること。
  it('[AC2] resolves the message on approve and on deny', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));

    act(() => registeredListener()(heldRequest('yes').request));
    act(() =>
      result.current.handlePeerInboundApproval({
        choice: PeerInboundApprovalChoice.APPROVE,
      }),
    );
    expect(mocks.resolveHeldMessage).toHaveBeenCalledWith('yes', 'approve');

    act(() => registeredListener()(heldRequest('no').request));
    act(() =>
      result.current.handlePeerInboundApproval({
        choice: PeerInboundApprovalChoice.DENY,
      }),
    );
    expect(mocks.resolveHeldMessage).toHaveBeenCalledWith('no', 'deny');
    expect(result.current.peerInboundApprovalRequest).toBeNull();
  });

  // [AC11] Expiry is a distinct outcome: `expired` tells the sending model
  // nobody was there, where `denied` says a human considered it and refused.
  // [AC11] 期限切れは独立した結果です。
  // expired は確認する人がいなかったことを、denied は人が内容を確認して拒否したことを、送信側のモデルに伝えます。
  // 【補足】299 秒時点ではまだ期限前、さらに 2 秒進めた（計 301 秒）時点で 'expire' が送られることから、
  // 既定期限が 300 秒であることを境界値で確認している。
  it('expires an unanswered request on the resolved deadline', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    act(() => registeredListener()(heldRequest('slow').request));

    await act(async () => { vi.advanceTimersByTime(299_000); });
    expect(mocks.resolveHeldMessage).not.toHaveBeenCalled();

    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(mocks.resolveHeldMessage).toHaveBeenCalledWith('slow', 'expire');
    expect(result.current.peerInboundApprovalRequest).toBeNull();
  });

  // 【補足】回答済みなら期限タイマーは解除され、後から 'expire' が二重に送られないこと。
  it('does not expire a request that was already answered', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    act(() => registeredListener()(heldRequest('quick').request));
    act(() =>
      result.current.handlePeerInboundApproval({
        choice: PeerInboundApprovalChoice.APPROVE,
      }),
    );
    await act(async () => { vi.advanceTimersByTime(600_000); });

    expect(mocks.resolveHeldMessage).toHaveBeenCalledTimes(1);
    expect(mocks.resolveHeldMessage).toHaveBeenCalledWith('quick', 'approve');
  });

  // [AC14] Released, evicted or settled at shutdown: the question is withdrawn
  // rather than left on screen offering to deny something already delivered.
  // [AC14] 解放、追い出し、シャットダウン時の確定が起きたら、確認を取り下げます。
  // すでに配信された内容を拒否できるように見える表示を残さないためです。
  it('withdraws the dialog when the gate aborts the request', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    const { request, controller } = heldRequest('withdrawn');
    act(() => registeredListener()(request));

    act(() => controller.abort());

    expect(result.current.peerInboundApprovalRequest).toBeNull();
    expect(mocks.resolveHeldMessage).not.toHaveBeenCalled();
  });

  // 【補足】取り下げ後は「表示中」の枠が空くので、次の要求を引き受けられること。
  it('accepts a new request after a withdrawal', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    const { request, controller } = heldRequest('withdrawn');
    act(() => registeredListener()(request));
    act(() => controller.abort());
    act(() => registeredListener()(heldRequest('next').request));

    expect(result.current.peerInboundApprovalRequest?.id).toBe('next');
  });

  // 【補足】heldCount（保留総数）4 件のうち表示中の 1 件を除いた 3 件が「他に待っている数」として表示されること。
  it('reports how many other messages are waiting', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    const { request } = heldRequest('busy');
    act(() => registeredListener()({ ...request, heldCount: 4 }));

    expect(result.current.peerInboundApprovalRequest?.otherHeldCount).toBe(3);
  });

  /**
   * [RA9] The weakest identity signal there is, and it arrives with the request.
   *
   * Resolving it here instead meant rendering the dialog with an unqualified
   * claim and correcting it a tick later, and doing a second registry read for an
   * answer the transport already had.
   */
  // [RA9] 最も弱い識別情報はリクエストと一緒に届きます。
  // この場所で改めて解決すると、裏付けのない情報でダイアログを表示してから次の処理で訂正し、転送層がすでに持つ情報をレジストリから再取得することになります。
  it('[RA9] marks a sender the registry knew about on arrival', async () => {
    const { result } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    act(() =>
      registeredListener()(
        heldRequest('known', new AbortController(), true).request,
      ),
    );

    expect(result.current.peerInboundApprovalRequest?.knownPeer).toBe(true);
    expect(mocks.isKnownPeerAddress).not.toHaveBeenCalled();
  });

  /**
   * [RA8] The approval dialog renders behind every other surface, so a question
   * taken while one of them is up would be pinned and time out where nobody can
   * see it. Declining is the same answer a second concurrent hold gets: the
   * message stays queued with its notice and `/peers`.
   */
  // [RA8] 承認ダイアログは他のすべての画面要素より背面に描画されます。
  // そのいずれかが表示中に確認を引き受けると、誰にも表示されないまま確認が固定され、期限切れになります。
  // ここで引き受けない場合は同時に2件目が来たときと同じで、メッセージはキューに残り、通知と /peers で確認できます。
  it('[RA8] declines to ask while another surface owns the screen', async () => {
    const { result } = await renderHook(() =>
      usePeerInboundApproval({ settings, canPrompt: false }),
    );

    let asked = true;
    act(() => {
      asked = registeredListener()(heldRequest('blocked').request);
    });

    expect(asked).toBe(false);
    expect(result.current.peerInboundApprovalRequest).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  // [RA8] The other half: a tool permission prompt can appear while this dialog
  // is already up, and it renders in front. Holding the claim would leave the
  // message pinned against release with its expiry still running.
  // [RA8] 逆に、このダイアログの表示中にもツール権限の確認が前面に出ることがあります。
  // 取得状態を維持すると、期限が進む一方で、メッセージを解放できなくなります。
  it('[RA8] gives the claim back when the screen is taken away', async () => {
    const { result, rerender } = await renderHook(
      ({ canPrompt }: { canPrompt: boolean }) =>
        usePeerInboundApproval({ settings, canPrompt }),
      { initialProps: { canPrompt: true } },
    );
    act(() => registeredListener()(heldRequest('displaced').request));
    expect(result.current.peerInboundApprovalRequest?.id).toBe('displaced');

    await act(async () => {
      rerender({ canPrompt: false });
    });

    expect(mocks.withdrawHeldMessageClaim).toHaveBeenCalledWith('displaced');
    expect(result.current.peerInboundApprovalRequest).toBeNull();
    // Not a denial and not an expiry: the message is still queued.
    // メッセージはキューに残っており、拒否にも期限切れにもなっていません。
    expect(mocks.resolveHeldMessage).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  // [AC22] Nothing registers when the feature is off.
  // [AC22] 機能が無効なら何も登録しません。
  it('registers no listener when cross-session messaging is disabled', async () => {
    mocks.isCrossSessionMessagingEnabled.mockReturnValue(false);
    await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    expect(mocks.setHeldMessageListener).not.toHaveBeenCalled();
  });

  // 【補足】アンマウント時に setHeldMessageListener(undefined) でリスナー登録を解除すること。
  // 解除しないと、画面が無いのにゲートが TUI に確認を依頼し続けてしまう。
  it('unregisters on unmount', async () => {
    const { unmount } = await renderHook(() => usePeerInboundApproval({ settings, canPrompt: true }));
    unmount();
    expect(mocks.setHeldMessageListener).toHaveBeenLastCalledWith(undefined);
  });
});
