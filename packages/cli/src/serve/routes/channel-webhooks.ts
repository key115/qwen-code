/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部サービス（CI、監視ツール等）からの Webhook を受け取り、
// チャネルワーカーのタスクキューへ投入する HTTP ルート
//   POST /channels/:channelName/webhooks/:source
// を登録する。登録は packages/cli/src/serve/server.ts（deps.enqueueChannelWebhookTask が
// ある場合のみ）。認証は通常の Bearer トークンではなく、設定ファイルで source ごとに定めた
// 共有シークレットを `x-qwen-webhook-secret` ヘッダーで照合する方式。
// 処理の流れ:
//   1. （任意）送信元 IP 単位のレート制限（認証前）
//   2. channelName/source から設定を引き、シークレットを定数時間比較で検証
//   3. channel+source 単位のレート制限（認証後）
//   4. express.json で本文をパース（1MB 上限）→ 必須項目・payload を検証
//   5. enqueueWebhookTask でワーカーへ投入し、受理されたら 202 Accepted を返す
import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import type { Application, Request, RequestHandler, Response } from 'express';
import type {
  ChannelWebhookConfig,
  ChannelWebhookSourceConfig,
  ChannelWebhookTask,
} from '@qwen-code/channel-base';
import type {
  ChannelWebhookAccepted,
  ChannelWebhookEnqueueErrorCode,
} from '../channel-webhook-ipc.js';
import { isChannelWebhookEnqueueError } from '../channel-webhook-ipc.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { RateLimiterInstance } from '../rate-limit.js';

// 【補足】プロトタイプ汚染（prototype pollution）対策で payload から取り除くキー。
// JS ではオブジェクトに `__proto__` などを設定すると全オブジェクト共通のプロトタイプを
// 書き換えられる恐れがあるため、外部入力をそのまま下流へ渡さない。
// MAX_PAYLOAD_DEPTH は深くネストした JSON による過大な処理負荷を防ぐための上限。
const PROTOTYPE_POLLUTION_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const MAX_PAYLOAD_DEPTH = 64;

// 【補足】ルートの依存。getChannelsConfig は呼ばれるたびに最新のチャネル設定を返す
// （server.ts 側で設定バージョンが変わっていれば再読込する）。rateLimiter / daemonLog は任意。
// `Pick<T, K>` は型 T から一部のメンバーだけを取り出すユーティリティ型で、必要最小限の
// インターフェースに依存させる（テストでモックしやすくする）ために使われている。
export interface ChannelWebhookRouteDeps {
  getChannelsConfig: () => Record<string, { webhooks?: ChannelWebhookConfig }>;
  safeBody: (req: Request) => Record<string, unknown>;
  enqueueWebhookTask: (
    task: ChannelWebhookTask,
  ) => Promise<ChannelWebhookAccepted>;
  rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
  daemonLog?: Pick<DaemonLogger, 'info' | 'warn'>;
}

export function registerChannelWebhookRoutes(
  app: Application,
  deps: ChannelWebhookRouteDeps,
): void {
  // 【補足】Express では app.post(path, ミドルウェア1, ミドルウェア2, ...) のように複数のハンドラを
  // 連ねられ、各ハンドラが next() を呼ぶと次へ進む。ここでは
  //   [認証前レート制限] → [認証 + 認証後レート制限] → [JSON パース] → [本処理]
  // の順に並べている。スプレッド `...(cond ? [mw] : [])` は条件付きでミドルウェアを差し込むイディオム。
  // JSON パースを認証の「後」に置くのは、未認証の要求に本文の読み込み・パースのコストを払わせないため。
  app.post(
    '/channels/:channelName/webhooks/:source',
    ...(deps.rateLimiter ? [createWebhookRateLimitMiddleware(deps)] : []),
    (req, res, next) => {
      const channelName = req.params['channelName'];
      const source = req.params['source'];
      if (!channelName || !source) {
        res.status(404).json({ error: 'Channel webhook route not found' });
        return;
      }

      // 【補足】Object.hasOwn で「自身のプロパティ」だけを見ることで、`toString` や `__proto__`
      // のような継承プロパティ名を source に指定されても設定として扱わないようにしている。
      // 未知の source でも 404 ではなく 401 を返し、どの source が存在するかを外部に漏らさない。
      const sources = deps.getChannelsConfig()[channelName]?.webhooks?.sources;
      const sourceConfig =
        sources && Object.hasOwn(sources, source) ? sources[source] : undefined;
      if (!sourceConfig) {
        deps.daemonLog?.warn('channel webhook authentication failed', {
          channelName,
          source,
        });
        res.status(401).json({ error: 'Invalid webhook secret' });
        return;
      }

      const secret = sourceConfig.secret;
      if (
        typeof secret !== 'string' ||
        secret.length === 0 ||
        !matchesWebhookSecret(req.get('x-qwen-webhook-secret'), secret)
      ) {
        deps.daemonLog?.warn('channel webhook authentication failed', {
          channelName,
          source,
        });
        res.status(401).json({ error: 'Invalid webhook secret' });
        return;
      }

      // 【補足】認証後のレート制限は channel+source 単位のキーで数える（正規の送信元が
      // 大量送信した場合の抑止）。認証前の IP 単位の制限とは別枠。
      if (
        deps.rateLimiter &&
        !deps.rateLimiter.checkRate(
          `webhook:${channelName}:${source}`,
          'mutation',
        )
      ) {
        sendWebhookRateLimitExceeded(res);
        return;
      }

      const locals = res.locals as {
        channelWebhook?: {
          channelName: string;
          source: string;
          sourceConfig: ChannelWebhookSourceConfig;
        };
      };
      // 【補足】res.locals はリクエスト単位で後続ミドルウェアへ値を受け渡すための入れ物。
      // 認証済みの source 設定を次の本処理ハンドラへ渡す。
      locals.channelWebhook = { channelName, source, sourceConfig };
      next();
    },
    express.json({ limit: '1mb' }),
    async (req, res) => {
      const locals = res.locals as {
        channelWebhook?: {
          channelName: string;
          source: string;
          sourceConfig: ChannelWebhookSourceConfig;
        };
      };
      // 【補足】認証ミドルウェアを通らずにここへ来ることは通常ないが、念のため（防御的に）401 で弾く。
      const webhook = locals.channelWebhook;
      if (!webhook) {
        res.status(401).json({ error: 'Invalid webhook secret' });
        return;
      }
      const { channelName, source, sourceConfig } = webhook;

      const body = deps.safeBody(req);
      const eventType = readRequiredBodyString(body, 'eventType', res);
      if (!eventType) {
        return;
      }
      const targetRef = readRequiredBodyString(body, 'targetRef', res);
      if (!targetRef) {
        return;
      }
      const title = readRequiredBodyString(body, 'title', res);
      if (!title) {
        return;
      }

      // 【補足】targetRef は設定ファイル側で定義された配信先（チャネル内の宛先）の参照名。
      // 呼び出し側が任意の宛先を指定できないよう、設定済みのものだけを許可する。
      if (!Object.hasOwn(sourceConfig.targets, targetRef)) {
        res.status(404).json({ error: 'Unknown channel webhook target' });
        return;
      }

      const payload = readPayload(body, res);
      if (!payload) {
        return;
      }

      const task: ChannelWebhookTask = {
        channelName,
        source,
        eventType,
        targetRef,
        title,
        payload,
      };
      if (typeof body['summary'] === 'string') {
        task.summary = body['summary'];
      }

      // 【補足】キュー投入が成功した時点で 202 Accepted を返す（タスクの実行完了は待たない非同期受付）。
      // 失敗時はエラーコードを HTTP ステータスへ変換して返す。
      try {
        await deps.enqueueWebhookTask(task);
        deps.daemonLog?.info('channel webhook task accepted', {
          channelName,
          source,
          eventType,
          targetRef,
        });
      } catch (error) {
        const enqueueError = classifyChannelWebhookEnqueueError(error);
        deps.daemonLog?.warn('channel webhook task enqueue failed', {
          channelName,
          source,
          eventType,
          targetRef,
          code: enqueueError.code,
        });
        res.status(enqueueError.status).json({
          error: 'Failed to enqueue channel webhook task',
          code: enqueueError.code,
          ...(enqueueError.detail ? { detail: enqueueError.detail } : {}),
        });
        return;
      }

      res.status(202).json({ accepted: true });
    },
  );
}

// 【補足】認証前のレート制限ミドルウェア。送信元アドレス単位（webhook:preauth:<ip>）で数え、
// シークレットの総当たり（brute force）を抑止する目的と考えられる【推測】。
function createWebhookRateLimitMiddleware(
  deps: Pick<ChannelWebhookRouteDeps, 'rateLimiter'>,
): RequestHandler {
  return (req, res, next) => {
    if (!deps.rateLimiter) {
      next();
      return;
    }
    if (
      deps.rateLimiter.checkRate(
        `webhook:preauth:${readRequestAddress(req)}`,
        'mutation',
      )
    ) {
      next();
      return;
    }
    sendWebhookRateLimitExceeded(res);
  };
}

function readRequestAddress(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function sendWebhookRateLimitExceeded(res: Response): void {
  res.status(429).json({
    error: 'Rate limit exceeded',
    code: 'rate_limit_exceeded',
    tier: 'mutation',
  });
}

// 【補足】必須の文字列フィールドを読み取る。不正なら 400 を返して undefined を返すので、
// 呼び出し側は undefined を見て即 return するだけでよい。res の型を Express の Response ではなく
// 必要最小限の構造型（structural type）で宣言しているのは、TypeScript が名前ではなく
// 形で型の互換性を判定する（Java の公称型と異なる）ためで、テストで簡単なモックを渡せる。
function readRequiredBodyString(
  body: Record<string, unknown>,
  key: 'eventType' | 'targetRef' | 'title',
  res: {
    status: (code: number) => {
      json: (body: Record<string, string>) => void;
    };
  },
): string | undefined {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0) {
    res.status(400).json({
      error: `Body field "${key}" must be a non-empty string`,
    });
    return undefined;
  }
  return value;
}

// 【補足】シークレットの照合。両方を SHA-256 でハッシュして長さを揃えてから timingSafeEqual
// （定数時間比較）で比べる。timingSafeEqual は長さが違うと例外を投げるため、ハッシュ化で長さを
// 揃えつつ、比較時間から正解の一部が推測されるタイミング攻撃（timing attack）を防いでいる。
function matchesWebhookSecret(
  candidate: string | undefined,
  expected: string,
): boolean {
  if (typeof candidate !== 'string') {
    return false;
  }

  const expectedDigest = createHash('sha256').update(expected).digest();
  const candidateDigest = createHash('sha256').update(candidate).digest();
  return timingSafeEqual(expectedDigest, candidateDigest);
}

// 【補足】任意項目 payload を検証する。省略時は空オブジェクト、配列や非オブジェクトは 400、
// ネストが深すぎても 400。通過した場合はトップレベルの危険キー（__proto__ 等）を除いた
// 浅いコピーを返す（ネスト内部のキーまではフィルタしない点に注意）。
function readPayload(
  body: Record<string, unknown>,
  res: {
    status: (code: number) => {
      json: (body: Record<string, string>) => void;
    };
  },
): Record<string, unknown> | undefined {
  const payload = body['payload'];
  if (payload === undefined) {
    return {};
  }
  if (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload)
  ) {
    if (!isWithinPayloadDepth(payload, MAX_PAYLOAD_DEPTH)) {
      res.status(400).json({
        error: `Body field "payload" exceeds maximum nesting depth (${MAX_PAYLOAD_DEPTH})`,
      });
      return undefined;
    }
    return Object.fromEntries(
      Object.entries(payload).filter(
        ([key]) => !PROTOTYPE_POLLUTION_KEYS.has(key),
      ),
    );
  }
  res.status(400).json({
    error: 'Body field "payload" must be an object when provided',
  });
  return undefined;
}

// 【補足】再帰呼び出しではなく明示的なスタックで深さ優先探索し、ネストの深さが maxDepth を
// 超えるかを判定する。再帰を使わないのは、悪意ある深いネストでコールスタックが溢れる
// （RangeError: Maximum call stack size exceeded）のを避けるため。
function isWithinPayloadDepth(value: unknown, maxDepth: number): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.depth > maxDepth) return false;
    if (typeof current.value !== 'object' || current.value === null) continue;
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value as Record<string, unknown>);
    for (const child of children) {
      stack.push({ value: child, depth: current.depth + 1 });
    }
  }
  return true;
}

// 【補足】キュー投入時の例外を { status, code } に分類する。既知のエラー型以外は 500 /
// channel_webhook_enqueue_failed にまとめ、内部の詳細はクライアントへ返さない。
// コード → ステータスの対応は下の statusForChannelWebhookEnqueueCode を参照。
function classifyChannelWebhookEnqueueError(error: unknown): {
  status: number;
  code: ChannelWebhookEnqueueErrorCode;
  detail?: string;
} {
  if (isChannelWebhookEnqueueError(error)) {
    return {
      status: statusForChannelWebhookEnqueueCode(error.code),
      code: error.code,
    };
  }
  return {
    status: 500,
    code: 'channel_webhook_enqueue_failed',
  };
}

function statusForChannelWebhookEnqueueCode(
  code: ChannelWebhookEnqueueErrorCode,
): number {
  switch (code) {
    case 'channel_webhook_invalid_task':
      return 400;
    case 'channel_webhook_target_unavailable':
      return 409;
    case 'channel_webhook_enqueue_timeout':
      return 504;
    case 'channel_worker_unavailable':
    case 'channel_webhook_queue_full':
      return 503;
    case 'channel_webhook_enqueue_failed':
      return 500;
    default:
      return 500;
  }
}
