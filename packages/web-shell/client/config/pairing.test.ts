// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { exchangePairingCode } from './pairing';
import { persistDaemonToken } from './daemon';

// 【補足】このファイルの役割: ./pairing.ts の exchangePairingCode() を検証する。
// ペアリング（pairing）とは、URL フラグメント `#pairing=<一回限りの招待コード>` を daemon の
// /web-shell/pairing/exchange へ POST し、端末用の長期トークン（device token）に交換する初回接続手順。
// 検証の観点:
// 1. 招待コードは交換前に URL から消す（履歴やスクリーンショット経由の漏えい防止）
// 2. 保存するのは交換後のデバイストークンだけ（persistDaemonToken）で、同じコードは二度送らない
// 3. 空コード・別オリジン宛て・失敗応答では POST しない／回復可能な失敗 { failed: true } を返す
// 【補足】jsdom 環境（ファイル先頭の @vitest-environment 指定）なので window.location / history が使える。

// 【補足】./daemon をモックし、トークン保存（sessionStorage 等への書き込み）の呼び出しだけを観測する。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、import より後に書いても import 前に効く。
vi.mock('./daemon', () => ({ persistDaemonToken: vi.fn() }));
// 【補足】各テスト後に fetch のスタブ解除・モック呼び出し履歴のクリア・URL の初期化を行い、
// テスト間で状態が漏れないようにする。
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('pairing bootstrap', () => {
  it('scrubs the invitation before exchanging and persists only the device token', async () => {
    // 【補足】fetch の中で window.location.hash を検査することで、「POST する時点で既に招待コードが
    // URL から消えている（他のフラグメント other=keep は残る）」ことを確認している。
    // その後、Authorization ヘッダーで招待コードを送ること、redirect: 'error'（リダイレクト先へ
    // 認証情報を漏らさない）、デバイストークンだけが保存されること、2 回目の呼び出しでは
    // コードが既に消えているので何も送らず undefined を返すことを順に確認する。
    window.history.replaceState(null, '', '/#pairing=one-time&other=keep');
    const fetchMock = vi.fn(async () => {
      expect(window.location.hash).toBe('#other=keep');
      return { ok: true, json: async () => ({ token: 'device-token' }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await exchangePairingCode(window.location.origin)).toEqual({
      token: 'device-token',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `${window.location.origin}/web-shell/pairing/exchange`,
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
      }),
    );
    expect(new Headers(vi.mocked(fetch).mock.calls[0]?.[1]?.headers)).toEqual(
      new Headers({ Authorization: 'Bearer one-time' }),
    );
    expect(persistDaemonToken).toHaveBeenCalledWith(
      'device-token',
      window.location.origin,
    );
    expect(await exchangePairingCode(window.location.origin)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('ignores an empty pairing fragment without POSTing it', async () => {
    // A truncated `#pairing=` can never match the server's bearer shape, so
    // boot must not spend a pre-auth request (and its rate-limit token) on a
    // certain 401.
    // 切り詰められた `#pairing=` はサーバーが期待する bearer 形式に決して一致しないので、
    // 起動処理は確実に 401 になる認証前リクエスト（とそのレート制限枠）を無駄にしてはならない。
    window.history.replaceState(null, '', '/#pairing=');
    vi.stubGlobal('fetch', vi.fn());
    expect(await exchangePairingCode(window.location.origin)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('#pairing=');
  });

  // 【補足】接続先 daemon が現在のページと別オリジン、または空文字（無効）の場合、招待コードを
  // 第三者へ送ってしまう危険があるため POST しない。ただし URL からはコードを消し、失敗を返す。
  it('never sends a fragment invitation to a different or invalid daemon target', async () => {
    vi.stubGlobal('fetch', vi.fn());
    for (const target of ['http://other.test', '']) {
      window.history.replaceState(null, '', '/#pairing=secret');
      expect(await exchangePairingCode(target)).toEqual({ failed: true });
      expect(window.location.hash).toBe('');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  // 【補足】it.each は同じテストをパラメータ違いで繰り返す（JUnit の @ParameterizedTest に相当）。
  // expired=HTTP 失敗（ok:false）、network=fetch 自体が例外、malformed=成功応答だが token が無い。
  // いずれも例外を投げず { failed: true } を返し、トークンを保存しないことを確認する。
  it.each(['expired', 'network', 'malformed'])(
    'returns a recoverable failure for %s',
    async (failure) => {
      window.history.replaceState(null, '', '/#pairing=secret');
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          if (failure === 'network') throw new Error('offline');
          return { ok: failure !== 'expired', json: async () => ({}) };
        }),
      );
      expect(await exchangePairingCode(window.location.origin)).toEqual({
        failed: true,
      });
      expect(persistDaemonToken).not.toHaveBeenCalled();
    },
  );
});
