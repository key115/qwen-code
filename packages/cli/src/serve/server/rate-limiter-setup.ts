/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import type { DaemonLogger } from '../daemon-logger.js';
import { createRateLimiter, type RateLimiterInstance } from '../rate-limit.js';
import type { ServeOptions } from '../types.js';

// 【補足】このファイルの役割: daemon（qwen serve）の HTTP サーバー（Express）に
// レート制限（rate limiting）ミドルウェアを組み込む。実体の制限ロジックは ../rate-limit.ts の
// createRateLimiter() にあり、ここではサーバーオプション（ServeOptions）から設定値を組み立てるだけ。
// packages/cli/src/serve/server.ts から mount: false で呼ばれ、認証ミドルウェアの後など
// 適切な位置に呼び出し側が自分で組み込む使い方をしている。

// 【補足】installRateLimiter の戻り値:
// - opts.rateLimit が無効なら undefined（レート制限なし）。
// - 有効なら RateLimiterInstance。options.mount が false でない限り app.use() で即マウントする。
// 3 つのティア（tier）で上限を分ける:
//   prompt（プロンプト送信・既定 10 回/窓）、mutation（状態変更系・既定 30）、read（参照系・既定 120）。
// 窓（window）の長さは既定 60 秒。`??` は null/undefined のときだけ右辺を使う演算子
// （Java の Optional.orElse に近い。0 は有効値として残る点が `||` と異なる）。
// onLimitReached / onError は daemonLog があるときだけ渡すログ出力用コールバック。
// onError のメッセージにある「fail-open」は、レート制限器自体が例外を出したときに
// リクエストを拒否せず通す方針を示す。key はログ肥大化を防ぐため先頭 64 文字に切り詰める。
export function installRateLimiter(
  app: Application,
  opts: ServeOptions,
  daemonLog: DaemonLogger | undefined,
  options: { mount?: boolean; workspaceQualifiedAcpEnabled?: boolean } = {},
): RateLimiterInstance | undefined {
  if (!opts.rateLimit) return undefined;

  const windowMs = opts.rateLimitWindowMs ?? 60_000;
  const rateLimiter = createRateLimiter({
    tiers: {
      prompt: { windowMs, max: opts.rateLimitPrompt ?? 10 },
      mutation: { windowMs, max: opts.rateLimitMutation ?? 30 },
      read: { windowMs, max: opts.rateLimitRead ?? 120 },
    },
    hostname: opts.hostname,
    workspaceQualifiedAcpEnabled: options.workspaceQualifiedAcpEnabled === true,
    onLimitReached: daemonLog
      ? (tier, key, suppressed) => {
          daemonLog.warn(
            `rate limit hit${suppressed > 0 ? ` (${suppressed} suppressed)` : ''}`,
            { tier, key: key.slice(0, 64) },
          );
        }
      : undefined,
    onError: daemonLog
      ? (err, path) => {
          daemonLog.warn(
            `rate limiter error (fail-open): ${err instanceof Error ? err.message : String(err)}`,
            { path },
          );
        }
      : undefined,
  });
  if (options.mount !== false) {
    app.use(rateLimiter.middleware);
  }
  return rateLimiter;
}
