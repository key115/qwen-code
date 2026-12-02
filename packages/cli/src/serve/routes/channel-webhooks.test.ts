/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { ChannelWebhookEnqueueError } from '../channel-webhook-ipc.js';
import { registerChannelWebhookRoutes } from './channel-webhooks.js';

// 【補足】このファイルの役割: packages/cli/src/serve/routes/channel-webhooks.ts の registerChannelWebhookRoutes() が登録する
// POST /channels/:channelName/webhooks/:source（外部サービスからの Webhook をチャネルワーカーのタスクキューへ投入する）のテスト。
// 認証は source ごとの共有シークレット（x-qwen-webhook-secret ヘッダー）で行う。ワーカーへの投入（enqueueWebhookTask）は
// vi.fn で差し替え、ルート側の認証・レート制限・本文検証（プロトタイプ汚染対策や入れ子の深さ制限を含む）・
// エラーコードと HTTP ステータスの対応を検証する。
// 本番での登録元は packages/cli/src/serve/server.ts の registerChannelWebhookRoutes() 呼び出し。

// 【補足】テスト用の express アプリとモックをまとめて作るハーネス。
// - チャネル設定は固定で、dingtalk-main チャネルの github-ci ソース（シークレット 'secret-value'、宛先 default だけ）を持つ
// - res.json をラップして呼び出し回数を数えるミドルウェアを先頭に入れ、1 つのリクエストに対して応答が
//   二重に書かれていないか（getJsonCallCount）を検証できるようにしている
// - express.json() はここでは登録しない（ルート自身が認証後に 1MB 上限で本文をパースするため）
// - enqueueWebhookTask は省略時に { accepted: true } を返すモック
function appHarness(opts?: {
  enqueueWebhookTask?: ReturnType<typeof vi.fn>;
  rateLimiter?: {
    checkRate: ReturnType<typeof vi.fn>;
  };
}) {
  const app = express();
  let jsonCallCount = 0;
  app.use((_req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      jsonCallCount += 1;
      return originalJson(body);
    }) as typeof res.json;
    next();
  });
  const enqueueWebhookTask =
    opts?.enqueueWebhookTask ??
    vi.fn(async () => ({
      accepted: true as const,
    }));

  registerChannelWebhookRoutes(app, {
    getChannelsConfig: () => ({
      'dingtalk-main': {
        webhooks: {
          sources: {
            'github-ci': {
              secret: 'secret-value',
              targets: {
                default: {
                  chatId: 'group-1',
                  senderId: 'webhook:github-ci',
                  isGroup: true,
                },
              },
            },
          },
        },
      },
    }),
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    enqueueWebhookTask,
    rateLimiter: opts?.rateLimiter,
  });

  return {
    app,
    enqueueWebhookTask,
    getJsonCallCount: () => jsonCallCount,
  };
}

describe('channel webhook routes', () => {
  // 【補足】正しいシークレットでの正常系: 202 Accepted を返し、パス由来のチャネル名・ソース名と本文の各項目を
  // まとめたタスクがワーカーへ投入される。
  it('accepts an authenticated webhook task', async () => {
    const h = appHarness();
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
        summary: 'main is red',
        payload: { branch: 'main' },
      });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ accepted: true });
    expect(h.enqueueWebhookTask).toHaveBeenCalledWith({
      channelName: 'dingtalk-main',
      source: 'github-ci',
      eventType: 'ci_failed',
      targetRef: 'default',
      title: 'CI failed',
      summary: 'main is red',
      payload: { branch: 'main' },
    });
  });

  // 【補足】payload 省略時は空オブジェクト {} を補ってタスクに入れる（任意項目 summary も省略されている）。
  it('defaults payload to an empty object', async () => {
    const h = appHarness();
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
      });

    expect(res.status).toBe(202);
    expect(h.enqueueWebhookTask).toHaveBeenCalledWith({
      channelName: 'dingtalk-main',
      source: 'github-ci',
      eventType: 'ci_failed',
      targetRef: 'default',
      title: 'CI failed',
      payload: {},
    });
  });

  // 【補足】payload から __proto__ / constructor / prototype キーを取り除くことを検証する（プロトタイプ汚染攻撃の防止）。
  // JSON に __proto__ キーを含めると、素朴なマージ処理で Object.prototype が書き換えられ全オブジェクトに影響しうる。
  // `['__proto__']` と計算プロパティ名で書いているのは、オブジェクトリテラルの `__proto__:` がプロトタイプ設定の
  // 特殊構文として解釈されるのを避け、通常のキーとして送るため。
  it('strips prototype pollution keys from payload objects', async () => {
    const h = appHarness();
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
        payload: {
          branch: 'main',
          ['__proto__']: { admin: true },
          constructor: { admin: true },
          prototype: { admin: true },
        },
      });

    expect(res.status).toBe(202);
    expect(h.enqueueWebhookTask).toHaveBeenCalledWith({
      channelName: 'dingtalk-main',
      source: 'github-ci',
      eventType: 'ci_failed',
      targetRef: 'default',
      title: 'CI failed',
      payload: { branch: 'main' },
    });
  });

  // 【補足】65 段の入れ子の payload は最大深さ（64）超過として 400 で拒否する。深い再帰処理によるスタック枯渇などの
  // サービス妨害（DoS）を防ぐための上限。
  it('rejects deeply nested payload objects', async () => {
    const h = appHarness();
    let payload: Record<string, unknown> = {};
    for (let i = 0; i < 65; i++) {
      payload = { next: payload };
    }

    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
        payload,
      });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: 'Body field "payload" exceeds maximum nesting depth (64)',
    });
    expect(h.enqueueWebhookTask).not.toHaveBeenCalled();
  });

  // 【補足】payload が文字列・数値・真偽値・配列のいずれかなら 400（payload は指定するならオブジェクトでなければならない）。
  it.each(['string payload', 123, true, ['array']])(
    'rejects non-object payload values: %s',
    async (payload) => {
      const h = appHarness();
      const res = await request(h.app)
        .post('/channels/dingtalk-main/webhooks/github-ci')
        .set('x-qwen-webhook-secret', 'secret-value')
        .send({
          eventType: 'ci_failed',
          targetRef: 'default',
          title: 'CI failed',
          payload,
        });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: 'Body field "payload" must be an object when provided',
      });
      expect(h.enqueueWebhookTask).not.toHaveBeenCalled();
    },
  );

  // 【補足】存在しないチャネル/ソースへの不正なリクエストでも、認証前のレート制限が送信元単位のキー（webhook:preauth:<アドレス>）で
  // 1 回だけ数えられる。パス中の任意のチャネル名・ソース名をキーに含めないことで、キーの種類が無制限に増えない（bounded）。
  it('rate limits pre-auth attempts with a bounded key', async () => {
    const rateLimiter = {
      checkRate: vi.fn(() => true),
    };
    const h = appHarness({ rateLimiter });

    const res = await request(h.app)
      .post('/channels/random-channel/webhooks/random-source')
      .set('x-qwen-webhook-secret', 'wrong')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
        payload: {},
      });

    expect(res.status).toBe(401);
    expect(rateLimiter.checkRate).toHaveBeenCalledTimes(1);
    expect(rateLimiter.checkRate).toHaveBeenCalledWith(
      expect.stringMatching(/^webhook:preauth:/u),
      'mutation',
    );
  });

  // 【補足】認証成功時は、認証前（送信元単位）に続いて認証後に「チャネル + ソース」単位（webhook:dingtalk-main:github-ci）でも数える。
  it('rate limits authenticated requests by channel and source', async () => {
    const rateLimiter = {
      checkRate: vi.fn(() => true),
    };
    const h = appHarness({ rateLimiter });

    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
        payload: {},
      });

    expect(res.status).toBe(202);
    expect(rateLimiter.checkRate).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/^webhook:preauth:/u),
      'mutation',
    );
    expect(rateLimiter.checkRate).toHaveBeenNthCalledWith(
      2,
      'webhook:dingtalk-main:github-ci',
      'mutation',
    );
  });

  // 【補足】誤ったシークレットのリクエストは認証前の枠だけを消費し、正規ソースの枠（チャネル + ソース単位）は消費しない。
  // 攻撃者が不正なリクエストを連打して正規の Webhook を締め出すことを防ぐ。
  it('does not spend configured-source quota for bad secrets', async () => {
    const rateLimiter = {
      checkRate: vi.fn(() => true),
    };
    const h = appHarness({ rateLimiter });

    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'wrong')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
        payload: {},
      });

    expect(res.status).toBe(401);
    expect(rateLimiter.checkRate).toHaveBeenCalledTimes(1);
    expect(rateLimiter.checkRate).toHaveBeenCalledWith(
      expect.stringMatching(/^webhook:preauth:/u),
      'mutation',
    );
  });

  // 【補足】シークレットが一致しなければ 401 で、タスクは投入されない。
  it('rejects invalid secrets', async () => {
    const h = appHarness();
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'wrong')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
        payload: {},
      });

    expect(res.status).toBe(401);
    expect(h.enqueueWebhookTask).not.toHaveBeenCalled();
  });

  // 【補足】未設定のソースでも、シークレット不一致と同じ 401「Invalid webhook secret」を返す。
  // 応答を揃えることで、どのソースが設定されているかを外部から推測させない。
  it('returns a uniform auth failure for unknown sources', async () => {
    const h = appHarness();
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/missing-source')
      .set('x-qwen-webhook-secret', 'wrong')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
        payload: {},
      });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Invalid webhook secret' });
    expect(h.enqueueWebhookTask).not.toHaveBeenCalled();
  });

  // 【補足】設定に無い宛先（targetRef: 'other'）を呼び出し元が指定しても 404 で拒否する。宛先は設定で決めたものだけに限る。
  it('rejects caller-supplied unconfigured target refs', async () => {
    const h = appHarness();
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'other',
        title: 'CI failed',
        payload: {},
      });

    expect(res.status).toBe(404);
    expect(h.enqueueWebhookTask).not.toHaveBeenCalled();
  });

  // 【補足】'__proto__' のような継承プロパティ名を宛先に指定しても 404。Object.hasOwn で自身のプロパティだけを見るため。
  it('rejects inherited target refs like __proto__', async () => {
    const h = appHarness();
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: '__proto__',
        title: 'CI failed',
        payload: {},
      });

    expect(res.status).toBe(404);
    expect(h.enqueueWebhookTask).not.toHaveBeenCalled();
  });

  // 【補足】必須の文字列項目（eventType / targetRef / title）が空文字なら 400。`[field]: ''` は計算プロパティ名で該当項目だけ上書きする。
  it.each(['eventType', 'targetRef', 'title'])(
    'rejects missing required string field %s',
    async (field) => {
      const h = appHarness();
      const res = await request(h.app)
        .post('/channels/dingtalk-main/webhooks/github-ci')
        .set('x-qwen-webhook-secret', 'secret-value')
        .send({
          eventType: 'ci_failed',
          targetRef: 'default',
          title: 'CI failed',
          [field]: '',
        });

      expect(res.status).toBe(400);
      expect(h.enqueueWebhookTask).not.toHaveBeenCalled();
    },
  );

  // 【補足】空の本文では最初に見つかった不足項目（eventType）のエラーを 1 回だけ返す。
  // res.json が 1 回しか呼ばれないこと（二重応答で "headers already sent" にならないこと）も確認する。
  it('rejects an empty body with a single 400 response', async () => {
    const h = appHarness();
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: 'Body field "eventType" must be a non-empty string',
    });
    expect(h.getJsonCallCount()).toBe(1);
    expect(h.enqueueWebhookTask).not.toHaveBeenCalled();
  });

  // 【補足】想定外の例外（ChannelWebhookEnqueueError 以外）は 500 と汎用コードにし、内部の詳細（'worker offline'）は返さない。
  it('returns 500 without leaking unexpected enqueue error details', async () => {
    const h = appHarness({
      enqueueWebhookTask: vi.fn(async () => {
        throw new Error('worker offline');
      }),
    });
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
      });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'Failed to enqueue channel webhook task',
      code: 'channel_webhook_enqueue_failed',
    });
  });

  // 【補足】以降は ChannelWebhookEnqueueError のコードごとの HTTP ステータス対応: ワーカー不在 → 503。
  it('returns 503 when the worker is unavailable', async () => {
    const h = appHarness({
      enqueueWebhookTask: vi.fn(async () => {
        throw new ChannelWebhookEnqueueError(
          'channel_worker_unavailable',
          'worker unavailable',
        );
      }),
    });
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
      });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: 'Failed to enqueue channel webhook task',
      code: 'channel_worker_unavailable',
    });
  });

  // 【補足】ワーカーの Webhook キューが満杯 → 503（一時的な過負荷なので再送で回復しうる）。
  it('returns 503 when the worker webhook queue is full', async () => {
    const h = appHarness({
      enqueueWebhookTask: vi.fn(async () => {
        throw new ChannelWebhookEnqueueError(
          'channel_webhook_queue_full',
          'queue full',
        );
      }),
    });
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
      });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: 'Failed to enqueue channel webhook task',
      code: 'channel_webhook_queue_full',
    });
  });

  // 【補足】宛先が Webhook 作業を受け付けられない状態 → 409（Conflict: 現在の状態と衝突）。
  it('returns 409 when the target cannot accept webhook work', async () => {
    const h = appHarness({
      enqueueWebhookTask: vi.fn(async () => {
        throw new ChannelWebhookEnqueueError(
          'channel_webhook_target_unavailable',
          'target unavailable',
        );
      }),
    });
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
      });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: 'Failed to enqueue channel webhook task',
      code: 'channel_webhook_target_unavailable',
    });
  });

  // 【補足】ワーカー側の検証でタスクが不正と判断された → 400。
  it('returns 400 when the worker rejects an invalid webhook task', async () => {
    const h = appHarness({
      enqueueWebhookTask: vi.fn(async () => {
        throw new ChannelWebhookEnqueueError(
          'channel_webhook_invalid_task',
          'invalid task',
        );
      }),
    });
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
      });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: 'Failed to enqueue channel webhook task',
      code: 'channel_webhook_invalid_task',
    });
  });

  // 【補足】ワーカーへの投入がタイムアウト → 504（Gateway Timeout）。
  it('returns 504 when enqueueing the webhook task times out', async () => {
    const h = appHarness({
      enqueueWebhookTask: vi.fn(async () => {
        throw new ChannelWebhookEnqueueError(
          'channel_webhook_enqueue_timeout',
          'timed out',
        );
      }),
    });
    const res = await request(h.app)
      .post('/channels/dingtalk-main/webhooks/github-ci')
      .set('x-qwen-webhook-secret', 'secret-value')
      .send({
        eventType: 'ci_failed',
        targetRef: 'default',
        title: 'CI failed',
      });

    expect(res.status).toBe(504);
    expect(res.body).toEqual({
      error: 'Failed to enqueue channel webhook task',
      code: 'channel_webhook_enqueue_timeout',
    });
  });
});
