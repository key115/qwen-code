// 【補足】このファイルの役割: web-shell-preauth.ts の isPreAuthWebShellRequest()
// （Bearer 認証より前に応答してよい Web Shell リクエストかを判定する関数）の単体テスト。
// - ブラウザのアドレスバー遷移や PWA のマニフェスト/サービスワーカー取得は Authorization ヘッダーを
//   付けられないため、これらは認証前に返す必要がある。一方で範囲を広げすぎると API や
//   セッションデータが無認証で読めてしまうので、「許可すべきもの」と「許可してはいけないもの」の
//   両方を it.each（パラメーター化テスト。JUnit の @ParameterizedTest に相当）で網羅する。
// - 本体の呼び出し元: serve/server/self-origin.ts、serve/run-qwen-serve.ts（web-shell-static.ts 経由）。
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { isPreAuthWebShellRequest } from './web-shell-preauth.js';

// 【補足】PWA 関連（マニフェスト、サービスワーカー、アセット）の判定。
describe('PWA pre-auth classification', () => {
  // 【補足】GET/HEAD なら、大文字表記や末尾スラッシュ付きでも許可される（Express のルート照合が
  // 大文字小文字を区別せず末尾スラッシュを許すため、それに合わせている）。
  it.each([
    '/manifest.webmanifest',
    '/manifest.webmanifest/',
    '/MANIFEST.WEBMANIFEST',
    '/sw.js',
    '/SW.JS/',
    '/assets/icon-192.png',
  ])('allows GET and HEAD for %s', (path) => {
    for (const method of ['GET', 'HEAD']) {
      expect(
        isPreAuthWebShellRequest({ method, path, headers: {} } as Request),
      ).toBe(true);
    }
  });

  // 【補足】POST などの書き込みメソッドは、公開パスであっても認証免除しない。
  it.each([
    '/sw.js',
    '/manifest.webmanifest',
    '/sw.js/extra',
    '/sw.js%2fextra',
    '/capabilities',
    '/session/abc/events',
  ])('does not exempt writes to %s', (path) => {
    expect(
      isPreAuthWebShellRequest({
        method: 'POST',
        path,
        headers: {},
      } as Request),
    ).toBe(false);
  });

  // 【補足】公開パスの下位パスや、パーセントエンコードした `/`（%2f）で公開範囲を
  // 広げられないこと、API パスが GET でも免除されないことを検証する。
  it.each([
    '/sw.js/extra',
    '/sw.js%2fextra',
    '/manifest.webmanifest/extra',
    '/capabilities',
    '/session/abc/events',
  ])('does not broaden public paths to %s', (path) => {
    expect(
      isPreAuthWebShellRequest({ method: 'GET', path, headers: {} } as Request),
    ).toBe(false);
  });
});

// 【補足】SPA のページパス（/plugins など）へのディープリンク判定。
// ブラウザの文書ナビゲーション（Accept: text/html）で、パスが完全一致（末尾スラッシュ・大文字は可）
// する GET/HEAD のときだけ免除する。JSON 要求、POST、下位パス、%2f による下位パスは免除しない。
describe('page deep links', () => {
  it.each([
    '/plugins',
    '/channels',
    '/live',
    '/scheduled-tasks',
    '/pr-watches',
    '/goals',
    '/artifacts',
    '/settings',
  ])('only exempts document GET/HEAD on exact %s', (path) => {
    for (const method of ['GET', 'HEAD']) {
      for (const pathname of [path, `${path}/`, path.toUpperCase()]) {
        expect(
          isPreAuthWebShellRequest({
            method,
            path: pathname,
            headers: { accept: 'text/html' },
          } as Request),
        ).toBe(true);
      }
    }
    for (const request of [
      { method: 'GET', path, headers: { accept: 'application/json' } },
      { method: 'POST', path, headers: { accept: 'text/html' } },
      {
        method: 'GET',
        path: `${path}/data`,
        headers: { accept: 'text/html' },
      },
      {
        method: 'GET',
        path: `${path}%2fdata`,
        headers: { accept: 'text/html' },
      },
    ])
      expect(isPreAuthWebShellRequest(request as Request)).toBe(false);
  });
});
