/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { ChannelDeliveryError } from '../../runtime/channel-delivery-ipc.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerChannelNotifyRoutes } from './channel-notify.js';

// 【補足】このファイルの役割: packages/cli/src/serve/routes/channel-notify.ts の registerChannelNotifyRoutes() が登録する
// チャネル通知ルート（POST /workspace/notify と POST /workspaces/:workspace/notify）のテスト。
// チャネル（DingTalk・Slack などの外部メッセージング連携）への実配信（deliverChannelMessage）は vi.fn で差し替え、
// ルートが担う「入力検証 → 対象ワークスペースの解決・信頼チェック → 配信依頼 → エラーコードを HTTP ステータスへ変換」を検証する。
// 本番での登録元は packages/cli/src/serve/server.ts の registerChannelNotifyRoutes() 呼び出し。

// 【補足】ワークスペースレジストリに入れる最小限の WorkspaceRuntime を作る。provenance はランタイムの出自
// （例: 'live-conversation' = Conversations 用の特別なランタイム）。
// WorkspaceRuntime['provenance'] はインデックスアクセス型で、型のプロパティの型だけを取り出す書き方。
function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted = true,
  provenance?: WorkspaceRuntime['provenance'],
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    provenance,
  } as WorkspaceRuntime;
}

// 【補足】ルートを登録した express アプリを作る。mutate（書き込み系ルートの認可ミドルウェアのファクトリー）は
// 渡されたオプションを strictOptions に記録して素通しする。これで「両ルートが strict モードで保護されているか」を検証できる。
// deliver は省略時に { delivered: true } を返すモック。`true as const` で型をリテラル true に絞っている。
function setup(options?: {
  deliver?: ReturnType<typeof vi.fn>;
  runtimes?: WorkspaceRuntime[];
}) {
  const app = express();
  app.use(express.json());
  const strictOptions: Array<{ strict?: boolean } | undefined> = [];
  const mutate = (value?: { strict?: boolean }): RequestHandler => {
    strictOptions.push(value);
    return (_req, _res, next) => next();
  };
  const primary = runtime('primary', '/work/main');
  const runtimes = options?.runtimes ?? [primary];
  const deliver =
    options?.deliver ?? vi.fn(async () => ({ delivered: true as const }));
  registerChannelNotifyRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    workspaceRegistry: createWorkspaceRegistry(runtimes),
    mutate,
    safeBody: (req) => req.body as Record<string, unknown>,
    deliverChannelMessage: deliver,
  });
  return { app, deliver, strictOptions };
}

// 【補足】正しい通知リクエストの本文: 本文テキストと、配信先（DingTalk チャネルのユーザー user-1）。
const body = {
  text: 'service unavailable',
  delivery: {
    kind: 'channel',
    target: {
      channelName: 'dingtalk',
      type: 'user',
      id: 'user-1',
    },
  },
};

describe('channel notify routes', () => {
  // 【補足】主ワークスペース向けの正常系: 配信が同期的に完了して 200 { delivered: true, deliveryId } を返し、
  // 配信関数には主ワークスペースのパスと、ルートが採番した deliveryId・チャネル名・宛先・本文が渡される。
  // strictOptions が 2 件とも { strict: true } なのは、2 つのルート（主・ID 付き）がどちらも strict な認可で登録されたため。
  it('delivers the primary workspace notification synchronously', async () => {
    const { app, deliver, strictOptions } = setup();

    const response = await request(app).post('/workspace/notify').send(body);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ delivered: true });
    expect(response.body.deliveryId).toEqual(expect.any(String));
    expect(deliver).toHaveBeenCalledWith('/work/main', {
      deliveryId: response.body.deliveryId,
      channelName: 'dingtalk',
      target: { type: 'user', id: 'user-1' },
      text: 'service unavailable',
    });
    expect(strictOptions).toEqual([{ strict: true }, { strict: true }]);
  });

  // 【補足】ワークスペース ID 付きルートでは、指定したワークスペース（secondary）のパスで配信が依頼される。
  it('routes a qualified notification only to the selected workspace', async () => {
    const secondary = runtime('secondary', '/work/secondary');
    const { app, deliver } = setup({
      runtimes: [runtime('primary', '/work/main'), secondary],
    });

    const response = await request(app)
      .post('/workspaces/secondary/notify')
      .send(body);

    expect(response.status).toBe(200);
    expect(deliver).toHaveBeenCalledWith(
      secondary.workspaceCwd,
      expect.objectContaining({ channelName: 'dingtalk' }),
    );
  });

  // 【補足】Conversations 用の特別なランタイム（provenance: 'live-conversation'）は ID を指定しても通知先として選べず、
  // 400 workspace_mismatch で拒否される（通常のワークスペース一覧から隠されている存在のため）。
  it('hides the Conversations runtime from qualified notifications', async () => {
    const live = runtime(
      'conversations',
      '/work/Conversations',
      true,
      'live-conversation',
    );
    const { app, deliver } = setup({
      runtimes: [runtime('primary', '/work/main'), live],
    });

    const response = await request(app)
      .post('/workspaces/conversations/notify')
      .send(body);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('workspace_mismatch');
    expect(deliver).not.toHaveBeenCalled();
  });

  // 【補足】想定外のフィールド（unexpected）を含む本文は、配信を依頼する前に 400 channel_delivery_invalid で拒否する。
  it('rejects invalid bodies before delivery', async () => {
    const { app, deliver } = setup();

    const response = await request(app)
      .post('/workspace/notify')
      .send({ ...body, unexpected: true });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('channel_delivery_invalid');
    expect(deliver).not.toHaveBeenCalled();
  });

  // 【補足】配信エラー（ChannelDeliveryError）のコードと HTTP ステータスの対応表を検証する:
  // ワーカー不在・キュー満杯 → 503（一時的に利用不可）、タイムアウト → 504、配信拒否・配信失敗 → 502（上流の失敗）。
  // 応答本文には（サニタイズ済みの）エラー文とコードだけを含める。
  it.each([
    ['channel_worker_unavailable', 503],
    ['channel_delivery_queue_full', 503],
    ['channel_delivery_timeout', 504],
    ['channel_delivery_rejected', 502],
    ['channel_delivery_failed', 502],
  ] as const)('maps %s to HTTP %i', async (code, status) => {
    const deliver = vi.fn(async () => {
      throw new ChannelDeliveryError(code, 'sanitized failure');
    });
    const { app } = setup({ deliver });

    const response = await request(app).post('/workspace/notify').send(body);

    expect(response.status).toBe(status);
    expect(response.body).toEqual({
      error: 'sanitized failure',
      code,
    });
  });

  // 【補足】未信頼のワークスペースは 403、存在しないワークスペースは 400 で拒否し、どちらも配信しない。
  it('rejects untrusted and unknown qualified workspaces', async () => {
    const { app, deliver } = setup({
      runtimes: [
        runtime('primary', '/work/main'),
        runtime('untrusted', '/work/untrusted', false),
      ],
    });

    const untrusted = await request(app)
      .post('/workspaces/untrusted/notify')
      .send(body);
    const unknown = await request(app)
      .post('/workspaces/missing/notify')
      .send(body);

    expect(untrusted.status).toBe(403);
    expect(unknown.status).toBe(400);
    expect(deliver).not.toHaveBeenCalled();
  });

  // 【補足】接続テスト専用のエンドポイント（/workspace/notify/test）は存在しない（404）ことを確認する。
  it('does not mount a separate connectivity-test endpoint', async () => {
    const { app } = setup();

    const response = await request(app)
      .post('/workspace/notify/test')
      .send(body);

    expect(response.status).toBe(404);
  });
});
