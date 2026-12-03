/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  detachDaemonClient,
  getPersistedClientId,
  getStableClientId,
  persistStableClientId,
} from './clientLifecycle.js';

// 【補足】このファイルの役割: clientLifecycle.ts（daemon セッションに接続するブラウザタブの
// クライアント ID（clientId）の生成・保存・読み出しと、detach リクエスト送信）のユニットテスト。
// 冒頭の `@vitest-environment jsdom` により、ブラウザの window / sessionStorage / localStorage を
// 模した jsdom 環境で実行される（Node 単体には sessionStorage が無いため）。
// 検証の柱:
//   - clientId はタブ単位の sessionStorage にセッションごとに保存され、localStorage は使わない
//     （複数タブが同じ ID を共有して daemon 側で同一クライアントと誤認されるのを防ぐ）
//   - 旧 WebUI 時代のキー名との互換性
//   - detach は fetch をモックして、URL・ヘッダー・keepalive・ステータス別の挙動を確認
describe('getStableClientId', () => {
  // 【補足】テスト間で保存済み ID が漏れないよう、毎回 sessionStorage を空にする。
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  // 【補足】引数で clientId が明示されていれば、保存済みの値や生成よりもそれを最優先する。
  it('returns provided clientId if given', () => {
    expect(getStableClientId('custom-id')).toBe('custom-id');
  });

  // 【補足】sessionId なしで呼ぶと `webui_` 付きの ID を新規生成するだけで、旧来のタブ単位キー
  // （'qwen-code-webui-client-id'）には書き込まない（後方互換用の保存は行わない）ことを確認する。
  it('generates a client ID without session storage compatibility fallback', () => {
    const id = getStableClientId(undefined);
    expect(id).toMatch(/^webui_/);
    expect(
      window.sessionStorage.getItem('qwen-code-webui-client-id'),
    ).toBeNull();
  });

  // 【補足】昔の実装はセッション区別なしのタブ単位キーに ID を保存していた。そこに値が残っていても
  // 読まない（セッションをまたいで同じ ID を使い回すと daemon 側の判定が混乱するため）。
  it('does not reuse the old tab-level client ID key', () => {
    window.sessionStorage.setItem('qwen-code-webui-client-id', 'old-client');

    const id1 = getStableClientId(undefined);

    expect(id1).toMatch(/^webui_/);
    expect(id1).not.toBe('old-client');
  });

  // 【補足】session-a 用に保存した ID は session-a でのみ再利用され、別セッション（session-b）では
  // 新規生成になる。リロード後に同じセッションへ同じ clientId で再接続できることの確認。
  it('prefers a session-specific client ID when available', () => {
    persistStableClientId('client-session-a', 'session-a');

    expect(getStableClientId(undefined, 'session-a')).toBe('client-session-a');
    expect(getStableClientId(undefined, 'session-b')).toMatch(/^webui_/);
  });

  // 【補足】localStorage は同一オリジンの全タブで共有されるため、使うと複数タブが同じ clientId に
  // なってしまう。タブごとに独立させるため sessionStorage だけを使うことを確認する。
  it('does not use localStorage (multi-tab isolation)', () => {
    getStableClientId(undefined);
    expect(window.localStorage.getItem('qwen-code-webui-client-id')).toBeNull();
  });
});

// 【補足】persistStableClientId: attach 成功時に daemon が発行した clientId を保存する関数のテスト。
describe('persistStableClientId', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  // 【補足】sessionId が無いと保存先キーを決められないので何も保存しない（旧タブ単位キーにも書かない）。
  it('does not persist daemon-issued client ID without a session', () => {
    persistStableClientId('client-daemon');

    expect(
      window.sessionStorage.getItem('qwen-code-webui-client-id'),
    ).toBeNull();
    expect(getStableClientId(undefined)).toMatch(/^webui_/);
  });

  // 【補足】セッションごとに別キーで保存され、互いに上書きしないこと。sessionId なしの呼び出しは
  // どちらも拾わず新規生成になる。
  it('persists daemon-issued client IDs per session', () => {
    persistStableClientId('client-a', 'session-a');
    persistStableClientId('client-b', 'session-b');

    expect(getStableClientId(undefined, 'session-a')).toBe('client-a');
    expect(getStableClientId(undefined, 'session-b')).toBe('client-b');
    expect(getStableClientId(undefined)).toMatch(/^webui_/);
  });

  // 【補足】clientId が undefined なら何も書き込まない（例外も投げない）。
  it('ignores missing client ID', () => {
    persistStableClientId(undefined);
    expect(
      window.sessionStorage.getItem('qwen-code-webui-client-id'),
    ).toBeNull();
  });

  // The key below is spelled out instead of imported on purpose. Every other
  // test here round-trips through `SESSION_CLIENT_ID_STORAGE_PREFIX`, so
  // renaming that constant moves the read and the write together and leaves
  // the suite green — while a tab that persisted its id under the historical
  // WebUI key loses it across the migration, and the daemon then sees a fresh
  // `X-Qwen-Client-Id` for the same controller. These two assertions are the
  // only thing that goes red on a rename.
  //
  // 日本語
  // 下のキー文字列は、import せずにあえてベタ書きしている。ここ以外のテストはすべて
  // `SESSION_CLIENT_ID_STORAGE_PREFIX` を経由した書き込み→読み出しの往復なので、その定数を
  // リネームしても読み書きが一緒に変わり、テストは緑のままになってしまう。一方で実際には、
  // 旧 WebUI のキーで ID を保存していたタブは移行時にその ID を失い、daemon からは同じコントローラー
  // （同じタブ）なのに新しい `X-Qwen-Client-Id` が来たように見える。キー名の変更で赤くなるのは
  // この 2 つのアサーションだけである。
  // 【補足】つまり「保存形式（キー名）は外部互換の契約」として固定するためのテスト。
  it('writes under the historical WebUI key', () => {
    persistStableClientId('client-a', 'session-a');

    expect(
      window.sessionStorage.getItem(
        'qwen-code-webui-client-id:session:session-a',
      ),
    ).toBe('client-a');
  });

  // 【補足】旧 WebUI 時代のタブが残した値を直接 sessionStorage に置き、新実装でも読めることを確認する。
  it('reads an id a WebUI-era tab left under the historical key', () => {
    window.sessionStorage.setItem(
      'qwen-code-webui-client-id:session:session-a',
      'legacy-client',
    );

    expect(getStableClientId(undefined, 'session-a')).toBe('legacy-client');
    expect(getPersistedClientId('session-a')).toBe('legacy-client');
  });

  it('percent-encodes the session id in the key', () => {
    // The suffix is part of the persisted shape too: a session id carrying `/`
    // or `:` would otherwise collide with the prefix's own separator.
    // キー末尾（セッション ID 部分）も永続化形式の一部である。`/` や `:` を含むセッション ID を
    // そのまま使うと、プレフィックス自身の区切り文字（`:`）と衝突してしまう。
    // 【補足】そのため encodeURIComponent でパーセントエンコード（/ → %2F、: → %3A）する。
    persistStableClientId('client-slash', 'work/space:1');

    expect(
      window.sessionStorage.getItem(
        'qwen-code-webui-client-id:session:work%2Fspace%3A1',
      ),
    ).toBe('client-slash');
  });
});

// 【補足】getPersistedClientId: 「保存済みなら返す、無ければ undefined」で、決して新規生成しない関数。
// actions.ts で表示中でないセッションを操作する際に使われる。
describe('getPersistedClientId', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  it('returns the persisted client ID for a session', () => {
    persistStableClientId('client-a', 'session-a');
    expect(getPersistedClientId('session-a')).toBe('client-a');
  });

  it('returns undefined (never generates) when nothing is persisted', () => {
    // Unlike getStableClientId, a miss must NOT mint a fresh id: callers act on
    // behalf of a non-current session and a generated id is not attached to it.
    // getStableClientId と違い、見つからないときに新しい ID を作ってはならない。呼び出し側は
    // 表示中でないセッションの代理として操作しており、新規生成した ID はそのセッションに attach されていないため。
    expect(getPersistedClientId('session-missing')).toBeUndefined();
  });
});

// 【補足】detachDaemonClient: daemon に `POST /session/:id/detach` を送る関数のテスト。
// 実ネットワークに出ないよう、グローバルの fetch を vi.stubGlobal で差し替え、既定では 204（成功）を返す。
// afterEach の vi.unstubAllGlobals() で本物の fetch に戻し、他のテストへ影響させない。
describe('detachDaemonClient', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 204 }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】clientId が無ければ切り離す対象を特定できないので、リクエスト自体を送らない。
  it('does nothing if clientId is not provided', async () => {
    await detachDaemonClient({
      baseUrl: 'http://localhost:3000',
      sessionId: 'sess-1',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  // 【補足】URL・メソッド・keepalive（タブを閉じる最中でも送信を完了させる fetch オプション）と、
  // ヘッダー（X-Qwen-Client-Id と Bearer トークン）を検証する。ヘッダーは Headers オブジェクトに
  // 変換して比較することで、キーの大文字小文字や渡し方（オブジェクト/Headers）の違いを吸収している。
  it('sends POST with keepalive: true', async () => {
    await detachDaemonClient({
      baseUrl: 'http://localhost:3000',
      token: 'tok',
      sessionId: 'sess-1',
      clientId: 'client-1',
    });
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:3000/session/sess-1/detach',
      expect.objectContaining({
        method: 'POST',
        keepalive: true,
      }),
    );
    expect(new Headers(vi.mocked(fetch).mock.calls[0]?.[1]?.headers)).toEqual(
      new Headers({
        'X-Qwen-Client-Id': 'client-1',
        Authorization: 'Bearer tok',
      }),
    );
  });

  // 【補足】baseUrl 末尾のスラッシュが複数あっても `//session` のような二重スラッシュ URL にならないこと。
  it('strips trailing slashes from baseUrl', async () => {
    await detachDaemonClient({
      baseUrl: 'http://localhost:3000///',
      sessionId: 'sess-1',
      clientId: 'client-1',
    });
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:3000/session/sess-1/detach',
      expect.anything(),
    );
  });

  // 【補足】204/404 以外（ここでは 500）は失敗として例外を投げ、呼び出し側でエラー処理できるようにする。
  it('throws on non-204/non-404 response', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ status: 500 });
    await expect(
      detachDaemonClient({
        baseUrl: 'http://localhost:3000',
        sessionId: 'sess-1',
        clientId: 'client-1',
      }),
    ).rejects.toThrow('Detach client failed (500)');
  });

  // 【補足】404 は「セッションが既に無い」＝切り離しの目的は達成済みなので、正常終了扱い。
  it('does not throw on 404 (session already gone)', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ status: 404 });
    await expect(
      detachDaemonClient({
        baseUrl: 'http://localhost:3000',
        sessionId: 'sess-1',
        clientId: 'client-1',
      }),
    ).resolves.toBeUndefined();
  });
});
