/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ゲート用ドライバー（hosted-*-driver.ts）が立てる Node 製の
// 中継プロキシ（daemon と Spring 製 managed-agent-server の間に挟まり、障害注入や観測を行う）が、
// 上流（upstream）の fetch 応答をクライアントへ返すときのヘッダー選別を一箇所にまとめたもの。
// - relayedHeaders(): 中継してよいヘッダーだけを残した辞書を返す。
// - relayUpstream(): ステータス・選別済みヘッダー・バッファ済みボディをそのまま返送する。
// 呼び出し元: hosted-latency / process-crash / shell-output / shell-unicode / store-failure /
// workspace-tool-turn / channel-fault / monitor-run-fault / recovery-blocked-wedge / workflow-fault の各 driver
// （一覧は hosted-relay-headers.test.ts で固定されている）。
import type { ServerResponse } from 'node:http';

// The Hosted drivers' Node proxies buffer the body fetch decoded and send it
// on, so only headers that still describe that body may follow it. Hop-by-hop
// fields (RFC 9110 §7.6.1, the proxy-auth pair, and every name the upstream
// `Connection` lists) describe Spring's connection: relaying its
// `Keep-Alive: timeout=60` let the daemon's fetch pool reuse a socket the
// proxy had just closed at its own 5 s idle timeout ("other side closed").
// Framing and coding fields describe bytes the proxy no longer holds; Node
// frames the buffered body itself.
//
// 日本語
// Hosted ドライバーの Node プロキシは、fetch が（圧縮を）デコードしたボディをバッファしてから送り直すため、
// そのボディを正しく記述し続けるヘッダーだけを後ろに付けてよい。ホップバイホップ（hop-by-hop）
// フィールド（RFC 9110 §7.6.1、proxy-auth の 2 種、および上流の `Connection` に列挙された全名前）は
// Spring 側のコネクションを記述するものである。その `Keep-Alive: timeout=60` を中継したところ、daemon の
// fetch コネクションプールが、プロキシ自身の 5 秒アイドルタイムアウトで直前に閉じたソケットを再利用してしまった
// （"other side closed" エラー）。フレーミング系・コーディング系のフィールド（content-length,
// transfer-encoding, content-encoding など）は、プロキシがもう保持していないバイト列を記述している。
// バッファ済みボディのフレーミングは Node が自分で行う。
// 【補足】Node の fetch（undici）は gzip 等を自動解凍するため、元の content-encoding / content-length を
// そのまま返すとクライアント側でボディ長や解凍処理が食い違う。それを防ぐための除外リスト。
const NOT_RELAYED = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'transfer-encoding',
  'upgrade',
  'trailer',
  'content-length',
  'content-encoding',
];

// 【補足】上流応答の Headers から、固定の除外リスト＋上流 `Connection` ヘッダーに列挙された名前
// （カンマ区切り、小文字化して比較）を取り除いた残りを、writeHead() に渡せるプレーンオブジェクトで返す。
// Headers の反復は小文字化済みの名前を返すので、Set による比較は大文字小文字を気にしなくてよい。
export function relayedHeaders(headers: Headers): Record<string, string> {
  const dropped = new Set([
    ...NOT_RELAYED,
    ...(headers.get('connection') ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  ]);
  return Object.fromEntries(
    [...headers].filter(([name]) => !dropped.has(name)),
  );
}

// The wholesale upstream relays — hosted-{latency,process-crash,
// shell-output,shell-unicode,store-failure,workspace-tool-turn,channel-fault}-driver.ts —
// pass through this one site, pinned by the caller list in
// hosted-relay-headers.test.ts. The drivers' other upstream replies write
// fixed header literals and must stay that way: a driver-local copy of the
// upstream header set would leak hop-by-hop spellings again, and nothing
// enforces it.
//
// 日本語
// 上流応答を丸ごと中継する箇所（hosted-{latency,process-crash,shell-output,shell-unicode,
// store-failure,workspace-tool-turn,channel-fault}-driver.ts）はすべてこの 1 箇所を通り、
// その呼び出し元一覧は hosted-relay-headers.test.ts で固定されている。ドライバーがそれ以外で上流に返す
// 応答は固定のヘッダーリテラルを書き込み、今後もそうでなければならない。ドライバー内に上流ヘッダー集合の
// コピーを持つと、ホップバイホップのヘッダー（表記揺れ含む）が再び漏れてしまい、しかもそれを防ぐ仕組みはない。
// 【注意: 実装との差異】上の英語コメントが列挙するのは 7 ドライバーだが、hosted-relay-headers.test.ts
// が固定している実際の呼び出し元は、さらに monitor-run-fault / recovery-blocked-wedge / workflow-fault の
// 3 ドライバーを含む計 10 ファイル。
// 【補足】body は呼び出し側で `Buffer.from(await upstream.arrayBuffer())` 等により読み切ったもの。
export function relayUpstream(
  res: ServerResponse,
  upstream: Response,
  body: Buffer,
): void {
  res.writeHead(upstream.status, relayedHeaders(upstream.headers));
  res.end(body);
}
