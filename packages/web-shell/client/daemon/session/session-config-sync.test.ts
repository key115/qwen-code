/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import {
  beginSessionConfigMutation,
  beginSessionConfigRead,
  observeSessionConfig,
  queueSessionConfigRefresh,
  resetSessionConfigSync,
  type SessionConfigSyncMap,
} from './session-config-sync.js';

// 【補足】このファイルの役割: session-config-sync.ts（セッション設定の読み込み/書き込みの
// 世代管理）のユニットテスト。非同期の GET（設定読み込み）と変更（モデル切替など）が前後した
// ときに「古い読み込み結果で新しい設定を上書きしない」ことを、順序を固定したシナリオで検証する。
// 実際の利用箇所は actions.ts / DaemonSessionProvider.tsx の設定同期処理。
describe('session config ordering', () => {
  // 【補足】セッションクライアントは WeakMap のキーとしてしか使われないため、空オブジェクトを
  // 型アサーション（as）で DaemonSessionClient に見せかけた簡易スタブで十分。
  // eventEpoch も undefined のまま一定なので、epoch 比較は常に一致する。
  const session = {} as DaemonSessionClient;

  // 【補足】書き込み 2 件が同時進行中のシナリオ:
  //   1. 書き込み 2 件の開始後に始めた読み込みは採用されない（read() === false）
  //   2. refresh を 2 回予約しても、1 件目が終わっただけ（まだ 1 件進行中）では実行されない
  //   3. 2 件目が終わると refresh は 1 回だけ実行される（finish の二重呼び出しも無視される）
  //   4. 古い読み込みは無効のまま。新しく始めた読み込みは採用される
  // await Promise.resolve() は、flushRefresh が queueMicrotask で予約した処理を実行させるための待ち。
  it('does not treat two unfinished writes as idle and reconciles once', async () => {
    const states: SessionConfigSyncMap = new WeakMap();
    const first = beginSessionConfigMutation(states, session);
    const second = beginSessionConfigMutation(states, session);
    const read = beginSessionConfigRead(states, session);
    const refresh = vi.fn();
    queueSessionConfigRefresh(states, session, refresh);
    queueSessionConfigRefresh(states, session, refresh);
    expect(read()).toBe(false);
    first.finish();
    await Promise.resolve();
    expect(refresh).not.toHaveBeenCalled();
    second.finish();
    second.finish();
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(read()).toBe(false);
    expect(beginSessionConfigRead(states, session)()).toBe(true);
  });

  // 【補足】読み込み → 書き込み開始 → 外部で設定変更を観測（observe、例: サーバーから設定変更の
  // 通知が来た）→ 書き込み完了、という順序。
  // - 書き込み前に始めた読み込み（pre-push read）は古いので不採用
  // - 書き込みの応答（acknowledgement）も、その間に observe が入ったので「もう最新ではない」
  //   （isCurrent() === false）。遅れて届いた応答で UI を戻さないための判定。
  it('rejects a pre-push read and a late acknowledgement', () => {
    const states: SessionConfigSyncMap = new WeakMap();
    const read = beginSessionConfigRead(states, session);
    const write = beginSessionConfigMutation(states, session);
    observeSessionConfig(states, session);
    write.finish();
    expect(read()).toBe(false);
    expect(write.isCurrent()).toBe(false);
  });

  // 【補足】GET を 2 回連続で発行した場合、後から始めた GET だけが有効。先に始めた GET の
  // 応答が遅れて届いても（ネットワーク順序の逆転）、古い値で上書きしない。
  it('rejects a GET which finishes after a newer GET', () => {
    const states: SessionConfigSyncMap = new WeakMap();
    const first = beginSessionConfigRead(states, session);
    const second = beginSessionConfigRead(states, session);
    expect(second()).toBe(true);
    expect(first()).toBe(false);
  });

  // 【補足】再接続（resetSessionConfigSync）で同じクライアントオブジェクトを使い回すケース。
  // 再接続前に始めた書き込み・読み込みは、オブジェクトが同じでも状態が作り直されるため無効になり、
  // 再接続後に始めた読み込みだけが有効になることを確認する。
  it('retires the old stream even when the session object is reused', () => {
    const states: SessionConfigSyncMap = new WeakMap();
    const oldWrite = beginSessionConfigMutation(states, session);
    const oldRead = beginSessionConfigRead(states, session);
    resetSessionConfigSync(states, session);
    const newRead = beginSessionConfigRead(states, session);
    oldWrite.finish();
    expect(oldWrite.isCurrent()).toBe(false);
    expect(oldRead()).toBe(false);
    expect(newRead()).toBe(true);
  });
});
