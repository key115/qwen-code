#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Black-box smoke client for the daemon's official ACP Streamable HTTP
 * transport (RFD #721), mounted at `/acp` by `qwen serve`.
 *
 * Usage:
 *   1. Start a daemon, e.g.:
 *        qwen serve --listen 127.0.0.1:8765 --token devtoken
 *      (or any port; copy the printed address)
 *   2. Run this client against it:
 *        ACP_BASE_URL=http://127.0.0.1:8765 ACP_TOKEN=devtoken \
 *          PROMPT="say hello in one word" node scripts/acp-http-smoke.mjs
 *
 * It drives: initialize → open connection stream → session/new →
 * open session stream → session/prompt, printing every session/update
 * notification and the final result. Exits non-zero on protocol failure.
 *
 * No SDK dependency — pure fetch + manual SSE parsing, so it doubles as
 * the minimal reference for what an ACP HTTP client must do.
 *
 * 日本語
 * `qwen serve` が `/acp` にマウントする、デーモン公式の ACP Streamable HTTP
 * トランスポート（RFD #721）をブラックボックスで確認するスモークテスト用クライアント。
 *
 * 使い方:
 *   1. デーモンを起動する（例は上記。ポートは任意で、表示されたアドレスをコピーする）。
 *   2. 環境変数 ACP_BASE_URL / ACP_TOKEN / PROMPT を指定してこのクライアントを実行する。
 *
 * 流れ: initialize → 接続ストリームを開く → session/new → セッションストリームを開く →
 * session/prompt。届いた session/update 通知と最終結果をすべて表示し、
 * プロトコル上の失敗があれば 0 以外の終了コードで終わる。
 *
 * SDK に依存せず fetch と手書きの SSE パースだけで書いているので、
 * 「ACP の HTTP クライアントが最低限やるべきこと」の参照実装も兼ねる。
 *
 * 【補足】ACP（Agent Client Protocol）は JSON-RPC 2.0 ベースのプロトコル。この HTTP 版では
 * - リクエスト（POST /acp）は 202 Accepted だけを即座に返し、
 * - 実際の応答や通知は GET /acp で開いた SSE（Server-Sent Events）ストリームに流れてくる。
 * ストリームは「接続単位（Acp-Connection-Id ヘッダー）」と「セッション単位
 * （Acp-Session-Id ヘッダーも付与）」の 2 種類があり、どちらに何が届くかを確かめるのが目的。
 * デーモン側の実装は packages/cli/src/serve/ 配下【推測】。
 */

const BASE = process.env['ACP_BASE_URL'] ?? 'http://127.0.0.1:8765';
const TOKEN = process.env['ACP_TOKEN'];
const PROMPT = process.env['PROMPT'] ?? 'Say hello in exactly one word.';
const CWD = process.env['ACP_CWD'];
// 【補足】設定はすべて環境変数から読む。ACP_CWD を指定すると session/new の作業ディレクトリになる。
// TOKEN があるときだけ Bearer 認証ヘッダーを付ける（`qwen serve --token` と対応）。

const authHeaders = TOKEN ? { authorization: `Bearer ${TOKEN}` } : {};

function log(...a) {
  console.log(...a);
}
function die(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

// 【補足】SSE レスポンス本文を読み、イベント 1 件ごとに `data: ` 行の JSON をパースして返す
// 非同期ジェネレーター（`async function*`。呼び出し側は `for await ... of` で 1 件ずつ受け取る）。
// - SSE ではイベント同士が空行（\n\n）で区切られるため、バッファに溜めて区切りごとに切り出す。
// - TextDecoder の `{ stream: true }` は、マルチバイト文字がチャンク境界で分断されても正しく復元するため。
// - signal が abort されたら reader.cancel() で読み取りを止め、ループを終わらせる。
// 簡易実装なので、1 イベント内の複数 data 行や `\r\n` 区切りには対応していない。
async function* sseFrames(res, signal) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  signal.addEventListener('abort', () => reader.cancel().catch(() => {}));
  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const line = frame.split('\n').find((l) => l.startsWith('data: '));
      if (line) yield JSON.parse(line.slice(6));
    }
  }
}

async function main() {
  log(`→ daemon: ${BASE}/acp`);

  // 1. initialize
  // 1. initialize（初期化）。成功すると 200 と、以後のリクエストで使う Acp-Connection-Id ヘッダーが返る
  const initRes = await fetch(`${BASE}/acp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  });
  if (initRes.status !== 200)
    die(`initialize expected 200, got ${initRes.status}`);
  const connId = initRes.headers.get('acp-connection-id');
  if (!connId) die('missing Acp-Connection-Id header');
  const initBody = await initRes.json();
  log(
    `✓ initialize: connectionId=${connId} protocolVersion=${initBody.result?.protocolVersion}`,
  );

  const connHeaders = { ...authHeaders, 'acp-connection-id': connId };

  // 2. connection-scoped stream (carries session/new reply)
  // 2. 接続単位のストリームを開く（session/new への応答はここに届く）
  const connAbort = new AbortController();
  const connStream = await fetch(`${BASE}/acp`, {
    headers: { accept: 'text/event-stream', ...connHeaders },
    signal: connAbort.signal,
  });
  if (!connStream.ok) die(`connection stream failed: ${connStream.status}`);

  // 【補足】ストリームの読み取りを先にバックグラウンドで開始し、id === 2（session/new）の応答を待つ
  // Promise を作っておく。即時実行の async 関数（IIFE）なので await せずに次へ進む。
  const newReply = (async () => {
    for await (const f of sseFrames(connStream, connAbort.signal)) {
      if (f.id === 2) return f;
    }
  })();

  // 【補足】サーバー側でストリームの購読が確立するのを少し待つ（100ms）。
  // これがないと session/new の応答がストリーム登録前に送られ、取りこぼす可能性がある【推測】。
  await new Promise((r) => setTimeout(r, 100));

  // 3. session/new
  // 3. session/new（セッション作成）。POST 自体は 202 を返し、本当の応答は手順 2 のストリームに届く。
  // Promise.race で 10 秒のタイムアウトを付けて応答を待つ（Java の future.get(timeout) に相当）。
  const ack = await fetch(`${BASE}/acp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...connHeaders },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: CWD ? { cwd: CWD } : {},
    }),
  });
  if (ack.status !== 202) die(`session/new expected 202, got ${ack.status}`);
  const reply = await Promise.race([
    newReply,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error('timeout')), 10_000),
    ),
  ]).catch((e) => die(`session/new reply: ${e.message}`));
  const sessionId = reply.result?.sessionId;
  if (!sessionId) die('session/new returned no sessionId');
  log(`✓ session/new: sessionId=${sessionId}`);

  // 4. session-scoped stream
  // 4. セッション単位のストリームを開く（session/update 通知、権限確認リクエスト、session/prompt の応答が届く）
  const sessAbort = new AbortController();
  const sessHeaders = { ...connHeaders, 'acp-session-id': sessionId };
  const sessStream = await fetch(`${BASE}/acp`, {
    headers: { accept: 'text/event-stream', ...sessHeaders },
    signal: sessAbort.signal,
  });
  if (!sessStream.ok) die(`session stream failed: ${sessStream.status}`);

  const promptDone = (async () => {
    let updates = 0;
    for await (const f of sseFrames(sessStream, sessAbort.signal)) {
      if (f.method === 'session/update') {
        updates++;
        const u = f.params?.update;
        if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
          process.stdout.write(u.content.text);
        }
      } else if (f.method === 'session/request_permission') {
        // Auto-allow the first offered option so the smoke run is non-interactive.
        // 提示された最初の選択肢を自動で許可し、スモークテストを対話なしで進める。
        // 【補足】ツール実行の許可確認はサーバー→クライアント方向の JSON-RPC リクエストなので、
        // 同じ id を付けた result を POST で返すことで応答する。
        const optionId = f.params?.options?.[0]?.optionId;
        log(`\n  ⚙ permission requested → auto-selecting "${optionId}"`);
        await fetch(`${BASE}/acp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...connHeaders },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: f.id,
            result: { outcome: { outcome: 'selected', optionId } },
          }),
        });
        // 【補足】id === 3 は session/prompt の最終応答（stopReason を含む）。ここでループを抜ける。
      } else if (f.id === 3 && (f.result || f.error)) {
        return { updates, result: f.result, error: f.error };
      }
    }
    return { updates };
  })();

  await new Promise((r) => setTimeout(r, 100));

  // 5. session/prompt
  // 5. session/prompt（プロンプト送信）。応答のストリーミングは手順 4 のストリームで受け、最大 60 秒待つ
  log(`→ prompt: ${JSON.stringify(PROMPT)}`);
  const pAck = await fetch(`${BASE}/acp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...connHeaders },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: PROMPT }] },
    }),
  });
  if (pAck.status !== 202)
    die(`session/prompt expected 202, got ${pAck.status}`);

  const done = await Promise.race([
    promptDone,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error('timeout')), 60_000),
    ),
  ]).catch((e) => die(`prompt: ${e.message}`));

  log('');
  if (done.error) die(`prompt error: ${JSON.stringify(done.error)}`);
  log(
    `✓ prompt complete: ${done.updates} session/update frames, stopReason=${done.result?.stopReason}`,
  );

  // 6. teardown
  // 6. 後片付け。両ストリームを中断し、DELETE /acp で接続を閉じる（失敗しても無視）
  connAbort.abort();
  sessAbort.abort();
  await fetch(`${BASE}/acp`, { method: 'DELETE', headers: connHeaders }).catch(
    () => {},
  );
  log('✓ DELETE /acp — connection closed');
  log('\nALL CHECKS PASSED ✅');
  process.exit(0);
}

main().catch((e) => die(e.stack ?? String(e)));
