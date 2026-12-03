/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Approval prompts for held cross-session peer messages.
 *
 * Registers this session as the review surface for the inbound gate. Only the
 * TUI does so: headless and ACP sessions have nowhere to show a prompt and keep
 * the text notice plus `/peers`, which is why the gate treats a listener as
 * optional rather than assuming one.
 */
// 保留中のセッション間メッセージの承認プロンプト。
// このセッションを受信確認の画面として登録するのは TUI だけ。
// 画面のない実行や ACP セッションには入力を求める場所がないため、テキストの通知と /peers を使う。
// 受信側がリスナーを任意とするのはこのため。
// 【補足】このファイルの役割: 別の Qwen Code セッション（ピア / peer）から届いたメッセージのうち、
// 受信側ゲート（inbound gate）で「承認待ち」として保留されたものについて、TUI に承認ダイアログを出すフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（canPrompt には「他のダイアログが出ていないこと」を渡す）。
//   ダイアログ本体は packages/harness/cli/src/ui/components/PeerInboundApprovalDialog.tsx。
// - 流れ:
//   1. コア側が保留メッセージを検出すると、setHeldMessageListener() で登録したリスナー onHeld を同期的に呼ぶ。
//   2. onHeld が true を返せば「この TUI が確認を引き受けた」、false なら引き受けない（テキスト通知と /peers で後から確認）。
//   3. ユーザーの選択に応じて resolveHeldMessage(id, 'approve' | 'deny') を呼ぶ。時間切れなら 'expire'。
//   4. 他のダイアログが手前に出たら withdrawHeldMessageClaim() で担当を返す。
// - セキュリティ上の意図: 他セッションからの指示をモデルが無条件に受け入れないよう、人間の確認を挟む仕組み【推測】。

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isCrossSessionMessagingEnabled,
  resolveHeldMessage,
  setHeldMessageListener,
  withdrawHeldMessageClaim,
  type HeldApprovalRequest,
} from '@qwen-code/core';
import { resolvePeerApprovalTimeoutMs } from '../../config/dialogExpiry.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  PeerInboundApprovalChoice,
  type PeerInboundApprovalRequestState,
  type PeerInboundApprovalResult,
} from '../components/PeerInboundApprovalDialog.js';

export interface UsePeerInboundApprovalParams {
  settings: LoadedSettings;
  /**
   * Whether a prompt raised now would actually be on screen.
   *
   * False while any other dialog or permission prompt owns the surface. The
   * approval dialog renders last of all of them, so a request taken while one of
   * them is up would be pinned and timing out where nobody can see it.
   */
  // 今プロンプトを出すと実際に画面に表示できるか。
  // 他のダイアログや権限確認が画面を使う間は false。
  // この承認ダイアログは最後に描画されるため、その間に引き受けると、見えないまま要求が固定され期限に向かってしまう。
  canPrompt: boolean;
}

export interface UsePeerInboundApprovalResult {
  /** The message currently being asked about, or null. */
  // 現在確認中のメッセージ。
  // なければ null。
  peerInboundApprovalRequest: PeerInboundApprovalRequestState | null;
  handlePeerInboundApproval: (result: PeerInboundApprovalResult) => void;
}

export function usePeerInboundApproval({
  settings,
  canPrompt,
}: UsePeerInboundApprovalParams): UsePeerInboundApprovalResult {
  const [request, setRequest] =
    useState<PeerInboundApprovalRequestState | null>(null);

  // The gate calls the listener from a socket callback and reads back, in the
  // same tick, whether we took the question. React state is too late for that,
  // so the outstanding id is tracked in a ref.
  // 受信側はソケットのコールバックからリスナーを呼び、同じ処理周期内で質問を引き受けたか読み取る。
  // React の状態更新では遅いため、応答待ちの ID は参照に保持する。
  const outstandingIdRef = useRef<string | null>(null);
  // 【補足】timerRef: 承認待ちの時間切れタイマー。settingsRef / canPromptRef: リスナー（一度だけ登録）から
  // 常に最新の設定・表示可否を読むための ref。描画のたびに最新値で上書きしている。
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const canPromptRef = useRef(canPrompt);
  canPromptRef.current = canPrompt;

  // 【補足】確認状態を片付ける共通処理（タイマー停止・担当 ID のクリア・ダイアログを閉じる）。
  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    outstandingIdRef.current = null;
    setRequest(null);
  }, []);

  useEffect(() => {
    // 【補足】セッション間メッセージ機能が無効ならリスナー自体を登録しない。
    if (!isCrossSessionMessagingEnabled()) return undefined;

    const onHeld = (held: HeldApprovalRequest): boolean => {
      // One prompt at a time. A second hold stays in the queue with its text
      // notice rather than stacking a dialog behind this one; returning false
      // tells the gate we are not asking, so it does not treat the entry as
      // pinned by a question nobody is being asked.
      // 一度に一つだけ確認する。
      // 二つ目はダイアログを背後に重ねずテキスト通知付きでキューに残す。
      // false を返して質問を担当しないと伝えることで、誰にも表示されていない質問が要求を固定するのを防ぐ。
      if (outstandingIdRef.current !== null) return false;
      // Another surface owns the screen. Taking the question anyway would pin the
      // entry and start its expiry behind a dialog that never renders it.
      // Declining leaves it queued with its text notice and `/peers`, exactly as
      // a second concurrent hold is handled.
      // 他の画面を表示中に引き受けると、ダイアログの背後で項目が固定され、表示されないまま期限を迎える。
      // 引き受けず、同時に二つ目の要求が来た場合と同様に、テキスト通知と /peers で確認できるキューに残す。
      if (!canPromptRef.current) return false;
      outstandingIdRef.current = held.id;

      setRequest({
        id: held.id,
        cause: held.cause,
        summary: held.summary,
        otherHeldCount: Math.max(0, held.heldCount - 1),
        // The weakest identity signal there is, and offered as exactly that: a
        // registry lookup, no probe, resolved by the transport when the message
        // arrived. Asking again here rendered the dialog with an unqualified
        // claim first and corrected it a tick later.
        // 到着時に通信側が登録状況を調べた結果だけを、弱い識別情報として提示する。
        // 接続して確かめた結果ではない。
        // ここで再照会すると、最初は無条件に識別できたように表示し、次の処理周期で訂正することになる。
        knownPeer: held.knownPeer,
      });

      // Withdrawn when the message leaves the queue some other way — released
      // by a policy change, evicted, or settled at shutdown.
      // 方針変更で許可された場合、キューから除かれた場合、終了時に処理が確定した場合など、他の経路でメッセージがキューを離れたら確認を取り下げる。
      held.signal.addEventListener(
        'abort',
        () => {
          if (outstandingIdRef.current === held.id) clear();
        },
        { once: true },
      );

      // 【補足】設定から承認待ちの制限時間を求め、0 より大きければ時間切れタイマーを張る（0 以下なら無期限）。
      const timeoutMs = resolvePeerApprovalTimeoutMs(settingsRef.current);
      if (timeoutMs > 0) {
        timerRef.current = setTimeout(() => {
          if (outstandingIdRef.current !== held.id) return;
          // Distinct from a denial: `expired` tells the sending model nobody
          // was there, where `denied` says a human considered it and refused.
          // expired は応答する人がいなかったことを送信元のモデルに伝える。
          // 人が確認して拒否したことを示す denied と区別する。
          resolveHeldMessage(held.id, 'expire');
          clear();
        }, timeoutMs);
      }

      return true;
    };

    // 【補足】リスナーはグローバルに 1 つだけ登録できる仕組みで、アンマウント時に undefined で登録解除する。
    setHeldMessageListener(onHeld);
    return () => {
      setHeldMessageListener(undefined);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [clear]);

  // The claim is given back when the screen is taken from us, not merely withheld
  // when it was never ours: a tool permission prompt can appear while this dialog
  // is already up, and it renders in front of this one.
  // 画面を使えない場合に最初から引き受けないだけでなく、使用中に他の画面が優先された場合も質問の担当を返す。
  // このダイアログの表示後にツールの権限確認が現れると、その方が手前に描画されるため。
  useEffect(() => {
    if (canPrompt) return;
    const id = outstandingIdRef.current;
    if (id === null) return;
    withdrawHeldMessageClaim(id);
    clear();
  }, [canPrompt, clear]);

  const handlePeerInboundApproval = useCallback(
    (result: PeerInboundApprovalResult) => {
      const id = outstandingIdRef.current;
      // Cleared first so the abort fired by resolving does not re-enter.
      // 応答を確定するときに発火する中止通知が再入しないよう、先に消去する。
      clear();
      if (id === null) return;
      resolveHeldMessage(
        id,
        result.choice === PeerInboundApprovalChoice.APPROVE
          ? 'approve'
          : 'deny',
      );
    },
    [clear],
  );

  return { peerInboundApprovalRequest: request, handlePeerInboundApproval };
}
