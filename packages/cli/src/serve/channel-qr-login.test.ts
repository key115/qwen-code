/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type {
  ChannelQrLoginDescriptor,
  ChannelQrLoginHandlers,
} from '@qwen-code/channel-base';
import {
  CHANNEL_QR_LOGIN_MAX_ACTIVE,
  CHANNEL_QR_LOGIN_RETENTION_MS,
  CHANNEL_QR_LOGIN_TTL_MS,
  ChannelQrLoginRegistry,
  TooManyChannelQrLoginsError,
} from './channel-qr-login.js';

// 【補足】このファイルの役割: ./channel-qr-login.ts の ChannelQrLoginRegistry（QR ログインのセッション管理）の
// ユニットテスト。QR ログインは「管理画面に QR を表示 → スマホでスキャン → チャネル側アダプターが成功を通知 →
// 認証情報を設定へ保存」という流れで、レジストリは各ログインの状態
// （pending / succeeded / failed / cancelled / expired）と QR 画像を保持する。
// ここでは状態遷移、秘密情報を外に出さないこと、件数上限、期限切れ、メモリ解放、クライアント間の分離、
// キャンセルと保存が競合したときの挙動を検証する。
// 呼び出し元（本番）: ./channel-management-service.ts の startQrLogin / qrLoginState / cancelQrLogin。

// 【補足】テスト用のハーネス（試験台）。外部依存をすべてフェイクに差し替える:
//  - clock / now: 時刻を手動で進められる偽の時計（advance(ms) で進める）
//  - scheduleInterval: setInterval の代わりに、スイーパー関数を `sweep` に保存するだけ。runSweep() で任意の時点に実行できる
//  - renderQrCode: QR 画像生成のフェイク。URL をそのまま data URL 風の文字列に埋め込む
//  - persist: 認証情報保存のフェイク（vi.fn なので呼び出し内容を検証できる）
//  - qrLogin.start: アダプター側の開始処理。渡されたコールバック群 `handlers` と中断シグナル `signal` を保存し、
//    停止用の dispose を返す。テストは emit() 経由でアダプターからの通知を模擬する
// 実時間のタイマーを使わないので、5 分の TTL のような時間依存の挙動も一瞬で決定的にテストできる。
function harness() {
  let clock = 1_000;
  let sweep: (() => void) | undefined;
  const persist = vi.fn(async () => {});
  const renderQrCode = vi.fn(async (url: string) => `data:image/png;${url}`);
  const dispose = vi.fn();
  let handlers: ChannelQrLoginHandlers | undefined;
  let signal: AbortSignal | undefined;
  const qrLogin: ChannelQrLoginDescriptor = {
    start: (h, s) => {
      handlers = h;
      signal = s;
      return dispose;
    },
  };
  const registry = new ChannelQrLoginRegistry({
    renderQrCode,
    persist,
    now: () => clock,
    scheduleInterval: (callback) => {
      sweep = callback;
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    },
    clearScheduledInterval: () => {},
  });
  const start = (channelName = 'my-qq', initiatorClientId?: string) =>
    registry.start({
      channelType: 'qq',
      channelName,
      qrLogin,
      ...(initiatorClientId !== undefined ? { initiatorClientId } : {}),
    });
  return {
    registry,
    start,
    persist,
    renderQrCode,
    dispose,
    emit: () => handlers!,
    signal: () => signal!,
    advance: (ms: number) => {
      clock += ms;
    },
    runSweep: () => sweep!(),
  };
}

/** Let the promise chains inside the handlers settle. （ハンドラ内の Promise チェーンが完了するまで待つ） */
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('ChannelQrLoginRegistry', () => {
  // 【補足】正常系の一連の流れ: 開始直後は pending → onQrCode で QR 画像（data URL）が見える →
  // onSuccess で persist に認証情報が渡り succeeded になる。完了後のビュー（ブラウザへ返す形）には
  // secret の値が一切含まれず、もう不要な QR 画像も消えていることを確認する。
  it('renders the QR payload and never exposes credential values', async () => {
    const h = harness();
    const { view } = h.start();
    expect(view.status).toBe('pending');

    h.emit().onQrCode('https://q.qq.com/connect?task_id=t1');
    await flush();
    const pending = h.registry.get(view.loginId)!;
    expect(pending.qrCodeDataUrl).toBe(
      'data:image/png;https://q.qq.com/connect?task_id=t1',
    );

    h.emit().onSuccess({ appID: 'app-1', appSecret: 'super-secret' });
    await flush();
    const done = h.registry.get(view.loginId)!;
    expect(done.status).toBe('succeeded');
    expect(h.persist).toHaveBeenCalledWith('my-qq', {
      appID: 'app-1',
      appSecret: 'super-secret',
    });
    // The secret reaches persist, never the wire shape.
    // （秘密情報は persist には届くが、通信で返す形（wire shape）には決して入らない）
    expect(JSON.stringify(done)).not.toContain('super-secret');
    expect(done.qrCodeDataUrl).toBeUndefined();
  });

  // 【補足】成功したら、アダプターが行っている上流（QQ のサーバー等）へのポーリングを止める:
  // dispose() が 1 回呼ばれ、AbortSignal が中断済み（aborted）になる。止めないと無駄な通信が続く。
  it('stops upstream polling once the login succeeds', async () => {
    const h = harness();
    const { view } = h.start();
    h.emit().onSuccess({ appID: 'a', appSecret: 's' });
    await flush();
    expect(h.dispose).toHaveBeenCalledOnce();
    expect(h.signal().aborted).toBe(true);
    expect(h.registry.get(view.loginId)!.status).toBe('succeeded');
  });

  // 【補足】スキャン自体が成功しても保存（persist）が失敗（例: 設定のリビジョン競合）したら、
  // ユーザーに「成功」と誤表示せず failed とエラー文を返す。
  it('reports a failed persist as failed rather than succeeded', async () => {
    const h = harness();
    h.persist.mockRejectedValueOnce(new Error('revision conflict'));
    const { view } = h.start();
    h.emit().onSuccess({ appID: 'a', appSecret: 's' });
    await flush();
    const done = h.registry.get(view.loginId)!;
    expect(done.status).toBe('failed');
    expect(done.error).toBe('revision conflict');
  });

  // 【補足】QR コード自体の有効期限が切れた（onExpired）ら古い画像を消し、状態は pending のまま。
  // その後アダプターが新しいコードを通知すれば新しい画像に差し替わる（古い QR をスキャンさせない）。
  it('drops the stale image when the adapter refreshes an expired code', async () => {
    const h = harness();
    const { view } = h.start();
    h.emit().onQrCode('first');
    await flush();
    expect(h.registry.get(view.loginId)!.qrCodeDataUrl).toBeDefined();

    h.emit().onExpired();
    expect(h.registry.get(view.loginId)!.qrCodeDataUrl).toBeUndefined();
    expect(h.registry.get(view.loginId)!.status).toBe('pending');

    h.emit().onQrCode('second');
    await flush();
    expect(h.registry.get(view.loginId)!.qrCodeDataUrl).toBe(
      'data:image/png;second',
    );
  });

  // 【補足】cancel() で cancelled になりアダプターを停止する。2 回目の cancel も true を返すが dispose は
  // 再度呼ばれない（冪等: idempotent）。存在しない ID は false。
  it('cancels and aborts, and stays idempotent', () => {
    const h = harness();
    const { view } = h.start();
    expect(h.registry.cancel(view.loginId)).toBe(true);
    expect(h.registry.get(view.loginId)!.status).toBe('cancelled');
    expect(h.dispose).toHaveBeenCalledOnce();
    expect(h.signal().aborted).toBe(true);
    expect(h.registry.cancel(view.loginId)).toBe(true);
    expect(h.dispose).toHaveBeenCalledOnce();
    expect(h.registry.cancel('missing')).toBe(false);
  });

  // 【補足】ブラウザが閉じられるなどして放置されたログインも、TTL 経過後のスイーパー実行で expired になり、
  // アダプターのポーリングが止まる（クライアントの操作が無くても資源が解放される）。
  it('expires an abandoned login and stops polling without a client', () => {
    const h = harness();
    const { view } = h.start();
    h.advance(CHANNEL_QR_LOGIN_TTL_MS + 1);
    h.runSweep();
    expect(h.registry.get(view.loginId)!.status).toBe('expired');
    expect(h.dispose).toHaveBeenCalledOnce();
    expect(h.signal().aborted).toBe(true);
  });

  // 【補足】同じクライアントが同じチャネルで再度 start（例: 画面の再読み込み）したら、新規作成せず
  // 既存の pending ログインに再接続（attached: true）する。
  it('reattaches the same pending login instead of starting a second one', () => {
    const h = harness();
    const first = h.start('my-qq', 'client-a');
    const again = h.start('my-qq', 'client-a');
    expect(again.attached).toBe(true);
    expect(again.view.loginId).toBe(first.view.loginId);
    expect(first.attached).toBe(false);
  });

  // 【補足】同時に pending にできるログイン数の上限（CHANNEL_QR_LOGIN_MAX_ACTIVE）を超えると
  // TooManyChannelQrLoginsError を投げる（外部へのポーリングを無制限に増やさないため）。
  it('caps concurrent pending logins per workspace', () => {
    const h = harness();
    for (let i = 0; i < CHANNEL_QR_LOGIN_MAX_ACTIVE; i++) h.start(`qq-${i}`);
    expect(() => h.start('one-too-many')).toThrow(TooManyChannelQrLoginsError);
  });

  // 【補足】上限に数えるのは pending のものだけ。1 件をキャンセル（終了状態）にすれば枠が空く。
  it('frees a cap slot once a login reaches a terminal state', () => {
    const h = harness();
    const started = [];
    for (let i = 0; i < CHANNEL_QR_LOGIN_MAX_ACTIVE; i++) {
      started.push(h.start(`qq-${i}`));
    }
    h.registry.cancel(started[0]!.view.loginId);
    expect(() => h.start('now-fits')).not.toThrow();
  });

  // 【補足】QR 画像は開始したクライアント（client-a）にだけ見せる。QR をスキャンされるとそのチャネルに
  // 紐付いてしまうので、他のクライアント（client-b）に画像を渡したりキャンセルさせたりしない。
  it('withholds the QR payload from a different client', async () => {
    const h = harness();
    const { view } = h.start('my-qq', 'client-a');
    h.emit().onQrCode('payload');
    await flush();
    expect(
      h.registry.get(view.loginId, 'client-a')!.qrCodeDataUrl,
    ).toBeDefined();
    const other = h.registry.get(view.loginId, 'client-b')!;
    expect(other.qrCodeDataUrl).toBeUndefined();
    // Status stays readable so a second tab can still show progress.
    // （状態だけは読めるので、2 つ目のタブでも進捗は表示できる）
    expect(other.status).toBe('pending');
    expect(h.registry.cancel(view.loginId, 'client-b')).toBe(false);
    expect(h.registry.get(view.loginId)!.status).toBe('pending');
  });

  // 【補足】アダプターの start() が同期的に例外を投げても、start 呼び出し元へ例外を伝播させず、
  // failed 状態のビューとエラー文を返す。
  it('records a synchronous adapter start failure as failed', () => {
    const h = harness();
    const throwing: ChannelQrLoginDescriptor = {
      start: () => {
        throw new Error('connector unavailable');
      },
    };
    const { view } = h.registry.start({
      channelType: 'qq',
      channelName: 'broken',
      qrLogin: throwing,
    });
    expect(view.status).toBe('failed');
    expect(view.error).toBe('connector unavailable');
  });

  // 【補足】キャンセル後に遅れて届いたアダプターのコールバック（onSuccess / onQrCode）は無視する:
  // 保存も行わず、状態も cancelled のまま、QR 画像も復活しない。
  it('ignores adapter callbacks that arrive after a terminal state', async () => {
    const h = harness();
    const { view } = h.start();
    h.registry.cancel(view.loginId);
    h.emit().onSuccess({ appID: 'a', appSecret: 's' });
    h.emit().onQrCode('late');
    await flush();
    expect(h.persist).not.toHaveBeenCalled();
    const done = h.registry.get(view.loginId)!;
    expect(done.status).toBe('cancelled');
    expect(done.qrCodeDataUrl).toBeUndefined();
  });

  // 【補足】終了状態のエントリは保持期間（CHANNEL_QR_LOGIN_RETENTION_MS）中はクライアントが結果を読めるよう残し、
  // 期間を 1ms でも過ぎたらスイーパーで削除する（境界の前後で確認）。
  it('keeps a terminal view readable, then reclaims the entry', () => {
    const h = harness();
    const { view } = h.start();
    h.registry.cancel(view.loginId);
    h.advance(CHANNEL_QR_LOGIN_RETENTION_MS - 1);
    h.runSweep();
    expect(h.registry.get(view.loginId)?.status).toBe('cancelled');
    h.advance(2);
    h.runSweep();
    expect(h.registry.get(view.loginId)).toBeUndefined();
  });

  // 【補足】開始→キャンセルを上限の 3 倍繰り返しても、終了済みエントリが残り続けない（メモリリークしない）ことを確認する。
  it('does not grow without bound across start/cancel cycles', () => {
    const h = harness();
    const ids: string[] = [];
    for (let i = 0; i < CHANNEL_QR_LOGIN_MAX_ACTIVE * 3; i++) {
      const { view } = h.start(`cycle-${i}`);
      ids.push(view.loginId);
      h.registry.cancel(view.loginId);
      h.advance(CHANNEL_QR_LOGIN_RETENTION_MS + 1);
      h.runSweep();
    }
    // The cap only counts pending logins, so a fresh start succeeding proves
    // nothing about reclamation. Assert each terminal entry is actually gone.
    // （上限は pending のログインしか数えないので、新規開始が成功しても回収されたことの証明にはならない。
    // 終了済みの各エントリが実際に消えていることを確認する）
    for (let i = 0; i < CHANNEL_QR_LOGIN_MAX_ACTIVE * 3; i++) {
      expect(h.registry.get(ids[i]!)).toBeUndefined();
    }
    expect(() => h.start('after-cycles')).not.toThrow();
  });

  // 【補足】競合ケース: 保存（persist）の実行中にキャンセルが届いた場合。persist を手動で完了させられる
  // Promise に差し替え（release() で resolve）、
  //  1. onSuccess → persist 開始（未完了のまま）
  //  2. cancel() を呼ぶ
  //  3. release() で persist を完了させる
  // という順序を作る。認証情報は既に保存されているので、状態は cancelled ではなく succeeded が正しい。
  it('reports succeeded when a cancel lands during an in-flight persist', async () => {
    const h = harness();
    let release: (() => void) | undefined;
    h.persist.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const { view } = h.start();
    h.emit().onSuccess({ appID: 'a', appSecret: 's' });
    await flush();
    h.registry.cancel(view.loginId);
    release!();
    await flush();
    // The credential is already committed, so 'cancelled' would be a lie.
    // （認証情報は既に確定しているので、'cancelled' と表示するのは嘘になる）
    expect(h.persist).toHaveBeenCalledOnce();
    expect(h.registry.get(view.loginId)!.status).toBe('succeeded');
  });

  // 【補足】逆に、スキャン成功の通知より前にキャンセルされていれば、一切書き込まない。
  it('does not write at all when cancel lands before the scan reports', async () => {
    const h = harness();
    const { view } = h.start();
    h.registry.cancel(view.loginId);
    h.emit().onSuccess({ appID: 'a', appSecret: 's' });
    await flush();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.registry.get(view.loginId)!.status).toBe('cancelled');
  });

  // 【補足】同じチャネルでもクライアントが違えば再接続せず、別のログインを作る（他人のログインに相乗りさせない）。
  it('gives different clients separate logins for the same channel', () => {
    const h = harness();
    const a = h.start('shared-qq', 'client-a');
    const b = h.start('shared-qq', 'client-b');
    expect(b.attached).toBe(false);
    expect(b.view.loginId).not.toBe(a.view.loginId);
  });

  // 【補足】レジストリ自体の破棄（ワークスペース停止時など）で、進行中の全ログインのアダプターを止める。
  it('dispose stops every session and clears the sweeper', () => {
    const h = harness();
    h.start('a');
    h.start('b');
    h.registry.dispose();
    expect(h.dispose).toHaveBeenCalledTimes(2);
    expect(h.signal().aborted).toBe(true);
  });
});
