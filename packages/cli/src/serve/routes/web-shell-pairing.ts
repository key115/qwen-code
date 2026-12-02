/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スマートフォンなど別端末の Web Shell をデーモンと「ペアリング」する REST ルート群。
// 流れ:
// 1. 認証済みの運用者が POST /web-shell/pairing を呼ぶと、ワンタイムの秘密値を URL フラグメント
//    （#pairing=...）に埋め込んだ招待 URL と、端末表示用の QR コード文字列を返す（有効期限 60 秒）。
// 2. 別端末がその URL を開き、秘密値を Bearer として POST /web-shell/pairing/exchange を呼ぶと、
//    長期利用の端末トークン（deviceId 付き）と交換される。招待は 1 回限りで削除される。
// 3. GET /web-shell/devices と DELETE /web-shell/devices/:id でペアリング済み端末を一覧・失効させる。
// セキュリティ上の工夫: 秘密値はサーバー側では SHA-256 ダイジェストでのみ保持し、交換時は Origin も照合する。
// ループバック（127.0.0.1 等）にのみ bind している場合や、トークン不要の開放状態では他端末から届かない／
// 意味が無いため、ペアリング機能自体を無効（active: false）にする。
// 登録元: packages/cli/src/serve/server.ts（グローバルな Bearer 認証ミドルウェアより前に登録されるため、
// 各ルートが自前で bearerAuth を付けている）。資格情報の保持は ../local-control/credentials.ts の CredentialStore。

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import express, { type Application, type Request } from 'express';
import { bearerAuth } from '../auth.js';
import type { CredentialStore } from '../local-control/credentials.js';
import { listLanCandidates } from '../local-control/lan-interfaces.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import {
  canonicalHost,
  formatHostForAuthority,
  isIpv4MappedLoopback,
  isLoopbackBind,
  isWildcardBind,
} from '../loopback-binds.js';
import { ACCESS_LOG_REJECT_LOCAL } from '../server/access-log.js';
import type { RateLimiterInstance } from '../rate-limit.js';

// 【補足】招待（ペアリングコード）の有効期間。
const PAIRING_TTL_MS = 60_000;

// 【補足】秘密値の SHA-256 ハッシュ（16 進）。招待テーブルのキーとして使い、秘密値そのものはメモリに残さない。
function digest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

// 【補足】リクエストが届いたプロトコルと Host ヘッダーから、クライアントが見ているオリジンの URL を組み立てる。
function requestUrl(req: Request): URL {
  return new URL(`${req.protocol}://${req.headers.host}`);
}

export function registerWebShellPairingRoutes(
  app: Application,
  credentials: CredentialStore,
  hostname: string,
  rateLimiter?: Pick<RateLimiterInstance, 'middleware' | 'checkRate'>,
): void {
  const invitations = new Map<string, { origin: string; expiresAt: number }>();
  // The loopback half canonicalizes the operator's spelling (`127.1`) the way
  // Node's bind does, so a short-spelled loopback listener keeps the Local
  // Control remediation path instead of minting invitations that only the
  // operator's own machine could redeem. The IPv4-mapped loopback spelling
  // (`::ffff:127.0.0.1`) binds the same loopback-only socket; its WHATWG
  // serialization matches neither `LOOPBACK_BINDS` nor the dotted-quad shape,
  // so it classifies through `isIpv4MappedLoopback`. `isLoopbackBind` itself
  // stays spelling-exact: the boot-time token check and the Host allowlist
  // depend on the raw value.
  //
  // 日本語
  // ループバック判定の半分は、運用者の表記（`127.1` など）を Node の bind と同じ方法で正規化する。これにより、
  // 省略表記のループバックで待ち受けているリスナーでも Local Control 側の対処経路が維持され、運用者自身の
  // マシンでしか使えない招待を発行してしまうことがない。IPv4 射影ループバック表記（`::ffff:127.0.0.1`）は
  // 同じループバック専用ソケットに bind するが、WHATWG での直列化形式が `LOOPBACK_BINDS` にもドット区切り
  // 4 つ組の形にも一致しないため、`isIpv4MappedLoopback` で分類する。`isLoopbackBind` 自体は表記に厳密な
  // ままにしてある。起動時のトークン確認と Host の許可リストが生の値に依存しているためである。
  // 【補足】available(): ペアリングが使える条件 = ループバック以外に bind している、かつプライマリリスナーへの
  // リクエストである、かつ認証なしで通れる開放状態ではない。
  const boundHost = canonicalHost(hostname);
  const available = (req: Request) =>
    !isLoopbackBind(boundHost) &&
    !isIpv4MappedLoopback(boundHost) &&
    listenerIdentityOf(req).kind === 'primary' &&
    !credentials.isOpen({ kind: 'primary' });

  // 【補足】招待の交換。まだ認証トークンを持たない端末が呼ぶので bearerAuth は付けず、代わりに
  // 送信元 IP 単位のレート制限（総当たり対策）を先に適用する。
  // 秘密値は base64url の 43 文字（32 バイト）で、招待の存在・期限・オリジン一致（URL のオリジンと
  // Origin ヘッダー）をすべて満たした場合のみ端末トークンを発行する。失敗理由は区別せず 401 で返す。
  app.post(
    '/web-shell/pairing/exchange',
    (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      if (
        rateLimiter &&
        !rateLimiter.checkRate(
          `pairing:preauth:${req.socket.remoteAddress ?? 'unknown'}`,
          'mutation',
        )
      ) {
        res.locals[ACCESS_LOG_REJECT_LOCAL] = true;
        res.status(429).json({
          error: 'Rate limit exceeded',
          code: 'rate_limit_exceeded',
          tier: 'mutation',
        });
        return;
      }
      next();
    },
    (req, res) => {
      const secret =
        req.headers.authorization?.match(/^Bearer ([\w-]{43})$/i)?.[1];
      const key = secret ? digest(secret) : '';
      const invitation = invitations.get(key);
      if (
        !available(req) ||
        !invitation ||
        invitation.expiresAt <= Date.now() ||
        invitation.origin !== requestUrl(req).origin ||
        (req.headers.origin && req.headers.origin !== invitation.origin)
      ) {
        res.locals[ACCESS_LOG_REJECT_LOCAL] = true;
        res.status(401).json({
          error: 'Pairing code expired or already used. Scan a fresh QR code.',
        });
        return;
      }
      const token = randomBytes(32).toString('base64url');
      // The id is what makes the credential addressable later: the operator
      // screen lists paired devices and revokes them individually, so the
      // exchange response has to name the device it just created.
      // この id によって、後から資格情報を指定できるようになる。運用者の画面はペアリング済み端末を一覧表示して
      // 個別に失効させるので、交換の応答では今作成した端末を名指しする必要がある。
      const deviceId = randomUUID();
      if (!credentials.addWebShellToken(deviceId, token)) {
        res.status(409).json({
          error:
            'Paired device limit reached. Restart the daemon to reset pairing.',
        });
        return;
      }
      invitations.delete(key);
      res.json({ token, deviceId });
    },
  );

  // Device management lives on the same surface because it is the other half
  // of pairing: a credential the operator can list and revoke, instead of one
  // that only a restart clears. Each route states its own authorization here
  // for the same reason as issuance above — this module mounts before the
  // global bearer middleware.
  // 端末管理はペアリングのもう半分なので同じ面（surface）に置く。再起動でしか消せない資格情報ではなく、
  // 運用者が一覧・失効できる資格情報にするためである。上の発行と同じ理由で、各ルートはここで自分の認可を
  // 明示している。このモジュールはグローバルな Bearer 認証ミドルウェアより前にマウントされるからである。
  app.get('/web-shell/devices', bearerAuth(credentials), (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ devices: credentials.listWebShellDevices() });
  });

  app.delete('/web-shell/devices/:id', bearerAuth(credentials), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!credentials.revokeWebShellToken(req.params['id'])) {
      res.status(404).json({ error: 'Unknown device' });
      return;
    }
    res.json({ revoked: true });
  });

  // 【補足】招待の発行。リクエストの Host がループバックやワイルドカード（0.0.0.0 等）だと他端末から到達できない
  // URL になるため、ホスト名を差し替える:
  // - ワイルドカードで bind している場合: LAN のネットワークインターフェース候補から選ぶ（候補が複数で
  //   未指定なら interfaces 一覧を返し、クライアントに address を選ばせる）
  // - 特定ホストで bind している場合: そのホスト名を使う
  // 招待テーブルは期限切れを掃除した上で最大 64 件に制限し、溢れたら最も古いもの（Map は挿入順）を捨てる。
  // encrypted は HTTPS かどうか。Web Shell の LocalControlQrButton.tsx がこれを見て「暗号化あり / HTTP」の表示を切り替える。
  app.post(
    '/web-shell/pairing',
    bearerAuth(credentials),
    ...(rateLimiter ? [rateLimiter.middleware] : []),
    express.json({ limit: '1kb' }),
    async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!available(req)) {
        res.json({ active: false });
        return;
      }
      try {
        const url = requestUrl(req);
        if (isLoopbackBind(url.hostname) || isWildcardBind(url.hostname)) {
          if (isWildcardBind(hostname)) {
            const interfaces = listLanCandidates();
            const address: unknown = req.body?.address;
            const selected =
              address === undefined && interfaces.length === 1
                ? interfaces[0]
                : interfaces.find((candidate) => candidate.address === address);
            if (!selected) {
              res.json({ active: true, interfaces });
              return;
            }
            url.hostname = formatHostForAuthority(selected.address);
          } else {
            url.hostname = formatHostForAuthority(hostname);
          }
        }
        const secret = randomBytes(32).toString('base64url');
        url.hash = `pairing=${secret}`;
        const { default: qrcode } = await import('qrcode-terminal');
        qrcode.setErrorLevel('Q');
        let qrText = '';
        qrcode.generate(url.toString(), { small: true }, (code) => {
          qrText = code.trimEnd();
        });
        const now = Date.now();
        for (const [key, invitation] of invitations) {
          if (invitation.expiresAt <= now) invitations.delete(key);
        }
        if (invitations.size >= 64) {
          invitations.delete(invitations.keys().next().value!);
        }
        const expiresAt = now + PAIRING_TTL_MS;
        invitations.set(digest(secret), { origin: url.origin, expiresAt });
        res.json({
          active: true,
          url: url.toString(),
          qrText,
          expiresInMs: PAIRING_TTL_MS,
          encrypted: url.protocol === 'https:',
        });
      } catch (error) {
        next(error);
      }
    },
  );
}
