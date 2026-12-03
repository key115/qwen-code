/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useOptionalDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import { useDaemonResource } from './useDaemonResource.js';

// 【補足】このファイルの役割: デーモンが過負荷（新しいセッション/プロンプトの受け付けを制限している状態）かを判定し、
// UI 側の「作成ボタンを一時停止する」などの判断材料（paused）を返す React フック。
// 呼び出し元: client/App.tsx（useDaemonOverloadPause({...}) を呼んで paused などを受け取る）。
// 判定材料は 2 つ:
//   - 能動的ポーリング: 5 秒ごとに loadDaemonStatus('summary') を呼び、runtime.loadAdmission.overloaded を見る。
//   - 受動的なヒント: リクエストが `system_overloaded` で拒否されたときに呼び出し側が渡す refusal（期限付き）。

// 【補足】過負荷による拒否のヒント。message は表示用、expiresAt はヒントの有効期限（エポックミリ秒）。
export interface OverloadRefusal {
  message: string;
  expiresAt: number;
}

// 【補足】OVERLOAD_REFUSAL_TTL_MS: 拒否ヒントの有効期間（15 秒。App.tsx が `Date.now() + OVERLOAD_REFUSAL_TTL_MS` で expiresAt を計算する）。
// OVERLOAD_POLL_INTERVAL_MS: 状態ポーリングの間隔（5 秒）。
export const OVERLOAD_REFUSAL_TTL_MS = 15_000;
export const OVERLOAD_POLL_INTERVAL_MS = 5_000;

/**
 * Combines the two load-admission pause sources: the proactive status poll
 * (`runtime.loadAdmission.overloaded`) and an unexpired `system_overloaded`
 * refusal hint. The poll side is derived each render; the refusal side is a
 * single expiring value owned by the caller, cleared through
 * `onRefusalExpired` so a poll gap cannot hide a fresh refusal and the UI
 * never stays paused longer than the daemon's retry hint without poll
 * confirmation.
 *
 * Best-effort by design: without an ancestor workspace provider (embedded
 * pickers, provider-less renders) the poll simply never runs instead of
 * throwing, and the reactive refusal hint still works.
 *
 * 日本語
 * 負荷受付（load-admission）による一時停止の 2 つの情報源を組み合わせる: 能動的な状態ポーリング
 * （`runtime.loadAdmission.overloaded`）と、期限切れでない `system_overloaded` 拒否ヒントである。
 * ポーリング側は毎レンダーで導出し、拒否側は呼び出し側が所有する単一の期限付き値で、
 * `onRefusalExpired` を通じてクリアされる。これにより、ポーリングの空白期間が新しい拒否を隠すことはなく、
 * またポーリングによる確認がない限り、デーモンの再試行ヒントより長く UI が停止状態に留まることもない。
 *
 * 設計上ベストエフォートである: 祖先にワークスペース Provider が無い場合（埋め込みピッカーや
 * Provider なしのレンダー）、例外を投げる代わりにポーリングを単に実行しないだけで、受動的な拒否ヒントは引き続き機能する。
 *
 * 【補足】戻り値: paused（どちらかの条件で停止中）、pollOverloaded（ポーリングで過負荷を確認）、
 * loadAdmission（最新の負荷受付情報）、refusalMessage（拒否ヒントのメッセージ）。
 */
export function useDaemonOverloadPause(options: {
  enabled: boolean;
  refusal: OverloadRefusal | null;
  onRefusalExpired: () => void;
}) {
  const { enabled, refusal, onRefusalExpired } = options;
  const workspace = useOptionalDaemonWorkspace();
  const actions = workspace?.actions;
  // A backgrounded tab must not issue the mount request either; becoming
  // visible re-enables the resource and its autoLoad effect.
  // 日本語
  // バックグラウンドのタブはマウント時のリクエストも出してはならない。
  // 表示状態に戻るとリソースとその autoLoad effect が再び有効になる。
  // 【補足】useState に関数を渡すと初回レンダー時だけ評価される（遅延初期化）。
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  // Track the mount/autoLoad request too: the interval guard alone would
  // stack a second summary on top of a mount request the daemon holds for
  // the full 30 s client timeout.
  // 日本語
  // マウント時/autoLoad のリクエストも追跡する: インターバル側のガードだけでは、デーモンがクライアント
  // タイムアウトの 30 秒いっぱい保持しているマウント時リクエストの上に、2 本目の summary を積んでしまう。
  // 【補足】pendingRef は進行中の load 呼び出し数。load の開始で +1、finally で -1 する。
  // `actions!` の `!` は非 null アサーション（undefined でないとコンパイラに伝える）。enabled 条件で
  // actions が undefined のときは load が呼ばれないことを前提にしている。
  const pendingRef = useRef(0);
  const load = useCallback(() => {
    pendingRef.current += 1;
    return actions!.loadDaemonStatus('summary').finally(() => {
      pendingRef.current -= 1;
    });
  }, [actions]);
  // autoLoad so an already-overloaded daemon is visible before the first
  // interval tick (and again after every reconnect, which re-creates load).
  // 日本語
  // autoLoad にしておくことで、すでに過負荷のデーモンを最初のインターバル到来前に検知できる
  // （再接続のたびに load が作り直されるので、そのたびにも再取得される）。
  const {
    data: report,
    error,
    reload,
  } = useDaemonResource(load, {
    enabled: enabled && actions !== undefined && visible,
    autoLoad: true,
  });
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (!enabled || actions === undefined) return;
    const timer = setInterval(() => {
      // Same guards as the status dialog poller: a saturated daemon can hold
      // a summary request for the full 30 s client timeout, and a hidden tab
      // should not add load to the condition being reported.
      // 日本語
      // 状態ダイアログのポーラーと同じガード: 飽和したデーモンは summary リクエストをクライアント
      // タイムアウトの 30 秒いっぱい保持し得るし、非表示のタブが報告対象の負荷をさらに増やすべきではない。
      if (document.hidden || inFlightRef.current || pendingRef.current > 0)
        return;
      inFlightRef.current = true;
      void reload().finally(() => {
        inFlightRef.current = false;
      });
    }, OVERLOAD_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, actions, reload]);

  // 【補足】拒否ヒントの期限が来たら onRefusalExpired を呼んで呼び出し側に消してもらう。
  // すでに期限切れなら遅延 0 で即座に呼ぶ（Math.max(0, ...)）。
  useEffect(() => {
    if (!refusal) return;
    const timer = setTimeout(
      onRefusalExpired,
      Math.max(0, refusal.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [refusal, onRefusalExpired]);

  const loadAdmission = report?.runtime.loadAdmission;
  // Freshness bound: useDaemonResource keeps the last payload across poll
  // failures and when disabled/unavailable. Gate on both the settled error
  // and enabled so stale overload data cannot revive during a retry or keep
  // creation disabled while status stops answering or the daemon is offline.
  // 日本語
  // 鮮度の担保: useDaemonResource はポーリング失敗時や無効化/利用不可の間も最後のペイロードを保持する。
  // 確定したエラーと enabled の両方で判定することで、再試行中に古い過負荷データが復活したり、
  // 状態取得が応答しなくなった間やデーモンがオフラインの間に作成が無効のままになったりしないようにする。
  const pollOverloaded =
    enabled && error === undefined && loadAdmission?.overloaded === true;
  const reactiveActive = refusal !== null && Date.now() < refusal.expiresAt;
  return {
    paused: pollOverloaded || reactiveActive,
    pollOverloaded,
    loadAdmission,
    refusalMessage: refusal?.message,
  };
}
