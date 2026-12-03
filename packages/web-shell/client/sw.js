/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Cache-first for same-origin build assets. Manifest, daemon API requests,
 * authenticated requests and event streams remain network-only. HTML is
 * never cached: an unavailable daemon gets a retry page, not a stale session.
 */

// 日本語（上のヘッダー説明の訳）
// 同一オリジンのビルド成果物はキャッシュ優先（cache-first）で返す。マニフェスト、デーモン API
// リクエスト、認証付きリクエスト、イベントストリーム（SSE）は常にネットワークから取得する。
// HTML は決してキャッシュしない: デーモンに繋がらないときは古いセッション画面ではなく再試行ページを出す。
//
// 【補足】このファイルの役割: Web Shell の PWA 用 Service Worker（ブラウザのバックグラウンドで動き、
// ページの fetch を横取りできるスクリプト）。client/pwa-registration.ts から登録される。
// TypeScript ではなく素の JS（var / function 構文）で書かれており、ビルド時に
// __WEB_SHELL_VERSION__ がバージョン文字列に置換される【推測】。
// 次行の `/* global ... */` は ESLint に既知のグローバル変数を伝える指示コメント。
/* global __WEB_SHELL_VERSION__, self, caches, URL, fetch, Response */

var VERSION =
  typeof __WEB_SHELL_VERSION__ !== 'undefined' ? __WEB_SHELL_VERSION__ : 'dev';
var SHELL_CACHE = 'qwen-code-shell-v1-' + VERSION;

// 【補足】install: 新しい Service Worker を待機させずに即座に有効化する（skipWaiting）。
// activate: 別バージョンの古いキャッシュを削除し、既に開いているページも即座に制御下に置く（clients.claim）。

self.addEventListener('install', function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys
          .filter(function (key) {
            return key.startsWith('qwen-code-shell-') && key !== SHELL_CACHE;
          })
          .map(function (key) {
            return caches.delete(key);
          }),
      ).then(function () {
        return self.clients.claim();
      });
    }),
  );
});

// 【補足】キャッシュにあればそれを返し、無ければネットワークから取得して 200 かつ
// 同一オリジン（type === 'basic'）の応答だけキャッシュに保存する。
// event.waitUntil でキャッシュ書き込み完了まで Service Worker を生かしておく。
async function readAsset(request, event) {
  var cache;
  try {
    cache = await caches.open(SHELL_CACHE);
    var cached = await cache.match(request);
    if (cached) return cached;
  } catch {
    // A disabled or full browser cache must not prevent loading the UI.
    // （ブラウザのキャッシュが無効・満杯でも、UI の読み込みを妨げてはならない）
  }
  var response = await fetch(request);
  if (cache && response.status === 200 && response.type === 'basic') {
    event.waitUntil(cache.put(request, response.clone()).catch(function () {}));
  }
  return response;
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  var url = new URL(request.url);
  // 【補足】GET 以外・認証ヘッダー付き・SSE・別オリジンは横取りしない（return するとブラウザ通常処理）。
  if (
    request.method !== 'GET' ||
    request.headers.has('Authorization') ||
    (request.headers.get('Accept') || '').includes('text/event-stream') ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  // Only content-addressed build chunks can safely outlive a deployment.
  // Any future unhashed file under /assets stays on the network by default.
  // 日本語
  // デプロイをまたいでキャッシュしても安全なのは、内容ハッシュ付きのビルドチャンクだけ。
  // 将来 /assets 配下にハッシュ無しのファイルが追加されても、既定ではネットワークから取得される。
  // 【補足】正規表現は「-（8 文字以上の英数字）.拡張子」で終わるファイル名（例: index-AbC123xy.js）に一致する。
  if (
    url.pathname.startsWith('/assets/') &&
    /-[a-zA-Z0-9_-]{8,}\.[^/]+$/.test(url.pathname)
  ) {
    event.respondWith(readAsset(request, event));
    return;
  }

  // 【補足】ページ遷移（HTML ドキュメント）はネットワークのみ。失敗時は英語/中国語の
  // 「接続できません」ページを 503 で返す（キャッシュされないよう no-store）。
  if (
    request.mode === 'navigate' &&
    (request.destination === 'document' || !request.destination)
  ) {
    event.respondWith(
      fetch(request).catch(function () {
        return new Response(
          '<!doctype html><html lang="en"><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width,initial-scale=1">' +
            '<title>Qwen Code unavailable</title><body>' +
            '<h1>Cannot reach Qwen Code / <span lang="zh-CN">无法连接 Qwen Code</span></h1>' +
            '<p>Reconnect to the daemon, then reload this page. / ' +
            '<span lang="zh-CN">请重新连接守护进程，然后重新加载此页面。</span></p>' +
            '<a href="" onclick="location.reload();return false">Try again / <span lang="zh-CN">重试</span></a></body></html>',
          {
            status: 503,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          },
        );
      }),
    );
  }
});
