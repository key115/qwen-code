/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CDP トンネルの実ブラウザ受け入れテスト用の小さな HTTP フィクスチャ
// （fixture）サーバー。run-real-chrome.mjs が子プロセスとして起動し、full-tools-smoke.mjs が
// navigate_page で実 Chrome のタブをこのページへ遷移させて、MCP ツール（スナップショット、クリック、
// ナビゲーション、コンソール・ネットワーク取得など）を検証する。
// エンドポイント:
//   /health     起動確認用（run-real-chrome.mjs の waitForJson が待つ）
//   /api/ready  ページ読み込み時に fetch される
//   /api/click  ボタンクリック時に fetch され 'clicked' を返す（#status に表示）
//   /target     リンク先ページ（ナビゲーション検証用）
//   その他      下の `page` の HTML
// ポートは環境変数 FIXTURE_PORT（既定 4180）。127.0.0.1 のみで待ち受ける。

import http from 'node:http';

const port = Number(process.env.FIXTURE_PORT || 4180);
// 【補足】テスト対象ページの HTML。ボタン文言・リンク文言・'qwen-fixture-clicked' のログ・'/api/click' は
// full-tools-smoke.mjs がスナップショット／コンソール／ネットワークの検証で照合する。
const page = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Qwen CDP Fixture</title></head>
  <body>
    <h1>Qwen CDP Fixture</h1>
    <button id="action">Run fixture action</button>
    <a id="target-link" href="/target">Open fixture target</a>
    <p id="status">idle</p>
    <script>
      console.log('qwen-fixture-ready');
      fetch('/api/ready');
      document.querySelector('#action').addEventListener('click', async () => {
        console.log('qwen-fixture-clicked');
        const response = await fetch('/api/click');
        document.querySelector('#status').textContent = await response.text();
      });
    </script>
  </body>
</html>`;

const server = http.createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"status":"ok"}');
    return;
  }
  if (request.url === '/api/ready') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ready":true}');
    return;
  }
  if (request.url === '/api/click') {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('clicked');
    return;
  }
  if (request.url === '/target') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(
      '<!doctype html><title>Qwen CDP Target</title><h1>Target reached</h1>',
    );
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(page);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`fixture listening on http://127.0.0.1:${port}`);
});
