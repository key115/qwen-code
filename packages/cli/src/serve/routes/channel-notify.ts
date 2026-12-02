/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）の HTTP ルートのうち、
// 「チャネル（Slack 等の外部メッセージング連携）へ通知メッセージを送る」エンドポイントを登録する。
// - POST /workspace/notify            : プライマリ（起動時に紐づいた）ワークスペース向け
// - POST /workspaces/:workspace/notify : パスパラメータで指定したワークスペース向け
// 実際の配信は deps.deliverChannelMessage（run-qwen-serve.ts で channelWorkerManager に接続）が
// チャネルワーカープロセスへ IPC で依頼する。登録は packages/cli/src/serve/server.ts から行われる。
// 本ファイルは「入力検証 → 配信依頼 → エラーコードを HTTP ステータスへ変換」だけを担う薄い層。
import { randomUUID } from 'node:crypto';
import type { Application, Request, RequestHandler, Response } from 'express';
import {
  ChannelDeliveryError,
  isChannelDeliveryError,
  type ChannelDeliveryAccepted,
  type ChannelDeliveryRequest,
} from '../../runtime/channel-delivery-ipc.js';
import {
  normalizeChannelDelivery,
  parseChannelDelivery,
} from '../../runtime/channel-delivery.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';

// 【補足】ルート登録に必要な依存をまとめた型（DI 用）。Java でいうコンストラクタ注入の引数群に相当。
// - boundWorkspace: プライマリワークスペースの作業ディレクトリ（cwd）
// - mutate: 書き込み系ルート用の認可ミドルウェアを返すファクトリ（auth.ts の createMutationGate）。
//   { strict: true } はトークン未設定のデーモンでも「信頼された要求」以外を 401 で拒否するモード。
// - safeBody: req.body を安全にオブジェクトとして取り出すヘルパー（不正値なら空オブジェクト）
// - deliverChannelMessage: 省略可能（`?:`）。チャネルワーカーが起動していない構成では undefined になる。
interface RegisterChannelNotifyRoutesDeps {
  boundWorkspace: string;
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  deliverChannelMessage?: (
    workspaceCwd: string,
    request: ChannelDeliveryRequest,
  ) => Promise<ChannelDeliveryAccepted>;
}

// 【補足】配信失敗を HTTP レスポンスへ変換する。ChannelDeliveryError 以外の想定外エラーは
// 詳細を漏らさず 502（上流失敗）として汎用メッセージを返す。コード別の対応:
//   channel_delivery_invalid → 400（入力不正）
//   channel_delivery_timeout → 504（ワーカー応答タイムアウト）
//   channel_worker_unavailable / channel_delivery_queue_full → 503（一時的に受け付け不可）
//   その他 → 502
function sendDeliveryError(res: Response, error: unknown): void {
  if (!isChannelDeliveryError(error)) {
    res.status(502).json({
      error: 'Channel delivery failed.',
      code: 'channel_delivery_failed',
    });
    return;
  }
  const status =
    error.code === 'channel_delivery_invalid'
      ? 400
      : error.code === 'channel_delivery_timeout'
        ? 504
        : error.code === 'channel_worker_unavailable' ||
            error.code === 'channel_delivery_queue_full'
          ? 503
          : 502;
  res.status(status).json({ error: error.message, code: error.code });
}

// 【補足】リクエストボディを検証して内部の配信要求へ変換する。
// 許可するキーは `text` と `delivery` のみ（未知のキーがあれば即 400 扱い）。
// deliveryId はここで randomUUID() により採番され、成功レスポンスにも返される。
// text の型・空文字チェックは normalizeChannelDelivery（runtime/channel-delivery.ts）側で行うため
// ここでの `as string` は型アサーション（実行時の変換ではない）に過ぎない。
function parseNotifyBody(
  body: Record<string, unknown>,
): ChannelDeliveryRequest {
  if (!Object.keys(body).every((key) => key === 'text' || key === 'delivery')) {
    throw new ChannelDeliveryError(
      'channel_delivery_invalid',
      'Invalid channel notification.',
    );
  }
  return normalizeChannelDelivery(
    randomUUID(),
    parseChannelDelivery(body['delivery']),
    body['text'] as string,
  );
}

export function registerChannelNotifyRoutes(
  app: Application,
  deps: RegisterChannelNotifyRoutesDeps,
): void {
  // 【補足】両ルート共通の配信処理。ワーカー未起動なら 503 相当のエラーを投げ、
  // 成功時は 200 { delivered: true, deliveryId } を返す。例外はすべて sendDeliveryError で整形する。
  const deliver = async (
    workspaceCwd: string,
    req: Request,
    res: Response,
  ): Promise<void> => {
    try {
      if (!deps.deliverChannelMessage) {
        throw new ChannelDeliveryError(
          'channel_worker_unavailable',
          'Channel worker is not running.',
        );
      }
      const request = parseNotifyBody(deps.safeBody(req));
      await deps.deliverChannelMessage(workspaceCwd, request);
      res.status(200).json({ delivered: true, deliveryId: request.deliveryId });
    } catch (error) {
      sendDeliveryError(res, error);
    }
  };

  // 【補足】プライマリワークスペース向け。未信頼（trusted でない）ワークスペースなら 403 で終了する。
  app.post(
    '/workspace/notify',
    deps.mutate({ strict: true }),
    async (req, res) => {
      if (
        !requireTrustedWorkspaceRuntime(deps.workspaceRegistry.primary, res)
      ) {
        return;
      }
      await deliver(deps.boundWorkspace, req, res);
    },
  );

  // 【補足】ワークスペース指定版。resolveWorkspaceRuntimeFromParam が未知・非アクティブな
  // ワークスペースに対して自前でエラーレスポンスを返し null を返すため、null なら即 return する。
  // provenance が 'live-conversation'（Conversations 用の仮想ワークスペース）の場合は
  // チャネル操作を予約済みとして 400 で拒否する。プライマリへフォールバックはしない。
  app.post(
    '/workspaces/:workspace/notify',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      if (runtime.provenance === 'live-conversation') {
        res.status(400).json({
          error:
            'Channel operations are unavailable in the Conversations workspace.',
          code: 'live_channel_management_reserved',
        });
        return;
      }
      await deliver(runtime.workspaceCwd, req, res);
    },
  );
}
