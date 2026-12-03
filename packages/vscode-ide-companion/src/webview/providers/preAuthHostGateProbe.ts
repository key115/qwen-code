/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as http from 'node:http';

// 【補足】このファイルの役割:
// - リモートウィンドウ（SSH 等）で、ローカルデーモン（qwen のバックエンドサーバー）が Webview からの接続を
//   Host ヘッダー検査（pre-auth Host gate）で拒否しないかを、拡張ホスト（Node.js 側）から事前に確かめる。
// - providers/WebViewProvider.ts の Web Shell 起動処理（bootstrap）で、vscode.env.remoteName があるときに呼ばれる。
//   true が返ると起動を中止し、Webview に 'webShellBootstrapError'（reason: 'daemonPreAuthHostGate'）を送って案内を出す。
// - これがないと、転送ポート番号がデーモンの待受ポートと異なる環境で、Webview 側の全リクエストが
//   原因不明のまま失敗する（ブラウザは 403 の中身を読めないため）。

/** Upper bound on one probe round-trip; a loopback daemon answers in ms. （1 回の確認の往復にかける上限時間。ループバック上のデーモンなら数ミリ秒で応答する） */
const PROBE_TIMEOUT_MS = 2_000;

/**
 * Ask the daemon's pre-auth Host gate whether it will reject requests that
 * carry `externalAuthority` as their Host header.
 *
 * The gate deliberately sits ahead of the CORS middleware (DNS-rebinding
 * defense), so its 403 carries no `Access-Control-Allow-Origin` and a
 * browser can never read it: cross-origin the fetch rejects with an opaque
 * `TypeError`, and same-origin the shell document itself is 403'd before any
 * script runs. The extension host is not CORS-bound, so it can ask the gate
 * directly — send the exact Host header the webview's browser WILL send (the
 * forwarded URL's authority) and let the gate answer authoritatively.
 *
 * Resolves `true` only on a 403 whose JSON body is
 * `{error: 'Invalid Host header'}`; any other status, a different or
 * malformed body, a timeout, or a connection error resolves `false`. Never
 * rejects.
 *
 * 日本語
 * デーモンの認証前 Host ゲート（pre-auth Host gate）に対し、`externalAuthority` を Host ヘッダーに
 * 持つリクエストを拒否するかどうかを問い合わせる。
 *
 * このゲートは DNS リバインディング攻撃への防御として、意図的に CORS ミドルウェアより手前に置かれている。
 * そのためゲートが返す 403 には `Access-Control-Allow-Origin` が付かず、ブラウザからは決して読めない。
 * クロスオリジンなら fetch は中身の分からない `TypeError` で失敗し、同一オリジンなら Shell の HTML 自体が
 * スクリプト実行前に 403 になる。一方、拡張ホストは CORS の制約を受けないので、ゲートに直接問い合わせられる。
 * つまり、Webview のブラウザが「実際に送るはず」の Host ヘッダー（転送後 URL の authority）をそのまま付けて送り、
 * ゲートに確実な答えを返させる。
 *
 * JSON 本文が `{error: 'Invalid Host header'}` の 403 のときだけ `true` で解決する。それ以外のステータス、
 * 異なる/壊れた本文、タイムアウト、接続エラーはすべて `false` で解決する。reject（例外的な失敗）は決してしない。
 * 【補足】呼び出し側が try/catch なしで `await` できるよう、すべての失敗を false に寄せている
 * （「拒否されると確実に分かったときだけ起動を止める」安全側の設計）。
 */
export function probePreAuthHostGateRejection(
  daemonBaseUrl: string,
  externalAuthority: string,
): Promise<boolean> {
  // 【補足】node:http はコールバック/イベント形式の API なので、Promise コンストラクタで包んで
  // async/await で使えるようにしている。resolve を複数回呼んでも最初の 1 回だけが有効になる。
  return new Promise<boolean>((resolve) => {
    let request: http.ClientRequest;
    try {
      request = http.get(
        `${daemonBaseUrl}/capabilities`,
        {
          // node:http honors an explicit Host header (fetch/undici treat it
          // as forbidden) — that override is the whole point of the probe.
          // node:http は明示した Host ヘッダーをそのまま使う（fetch/undici は Host を禁止ヘッダーとして扱う）。
          // この Host の上書きこそが、この確認処理の肝である。
          headers: { Host: externalAuthority },
          timeout: PROBE_TIMEOUT_MS,
        },
        (response) => {
          // 【補足】レスポンス本文はストリームで少しずつ届くので、'data' で溜めて 'end' でまとめて解析する。
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            if (response.statusCode !== 403) {
              resolve(false);
              return;
            }
            try {
              const body: unknown = JSON.parse(
                Buffer.concat(chunks).toString('utf8'),
              );
              resolve(
                (body as { error?: unknown } | null)?.error ===
                  'Invalid Host header',
              );
            } catch {
              resolve(false);
            }
          });
          response.on('error', () => resolve(false));
        },
      );
    } catch {
      resolve(false);
      return;
    }
    request.on('error', () => resolve(false));
    // 【補足】'timeout' イベントは通知だけで接続は切れないため、destroy() で明示的に切断する。
    request.on('timeout', () => {
      request.destroy();
      resolve(false);
    });
  });
}
