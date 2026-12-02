/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import {
  LiveSetupError,
  type LiveSetupApiKeyMutation,
  type LiveSetupController,
  type LiveSetupUpdate,
} from '../live/live-setup-controller.js';
import { safeBody } from '../server/request-helpers.js';

// 【補足】このファイルの役割: Live Voice（リアルタイム音声対話機能）の設定用 HTTP ルートを登録する。
//   GET  /live/setup         : 現在の設定状態（有効/無効、API キーの有無、モデル等）を返す
//   POST /live/setup         : 設定を部分更新する（enabled / shortcut / apiKey / model / voice / endpoint）
//   POST /live/setup/install : ネイティブの Qwen Live Host のインストールを再試行する
//   POST /live/setup/launch  : Qwen Live Host を起動する
// ビジネスロジックは packages/cli/src/serve/live/live-setup-controller.ts の LiveSetupController にあり、
// 本ファイルは入力検証とエラー → HTTP ステータスの変換のみを担う。
// 登録元は packages/cli/src/serve/server.ts（registerLiveSetupRoutes 呼び出し）。
export interface RegisterLiveSetupRoutesDeps {
  controller: LiveSetupController;
  mutate: (options?: { strict?: boolean }) => RequestHandler;
}

// 【補足】`Parameters<RequestHandler>[1]` は RequestHandler 関数型の第 2 引数の型（= Response）を取り出す
// 型演算。LiveSetupError は自前のステータスとコードを持つのでそのまま返し、それ以外は詳細を伏せて 500。
function sendError(res: Parameters<RequestHandler>[1], error: unknown): void {
  if (error instanceof LiveSetupError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({
    error: 'Live Voice setup failed.',
    code: 'live_setup_failed',
  });
}

// 【補足】API キーの変更指示を解析する。誤操作でキーを消したり空文字で上書きしたりしないよう、
// 明示的な操作だけを受け付ける:
//   { operation: 'replace', value: '<空白でない 4096 文字以内の文字列>' } → キーを置き換え
//   { operation: 'clear' }                                                → キーを削除
// それ以外の形はすべて 400（invalid_live_api_key）。
function parseApiKeyMutation(value: unknown): LiveSetupApiKeyMutation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new LiveSetupError(
      'apiKey must be an explicit replace or clear operation.',
      'invalid_live_api_key',
      400,
    );
  }
  const record = value as Record<string, unknown>;
  if (
    record['operation'] === 'replace' &&
    typeof record['value'] === 'string' &&
    record['value'].trim().length > 0 &&
    record['value'].length <= 4096
  ) {
    return { operation: 'replace', value: record['value'] };
  }
  if (record['operation'] === 'clear') return { operation: 'clear' };
  throw new LiveSetupError(
    'apiKey must be an explicit replace or clear operation.',
    'invalid_live_api_key',
    400,
  );
}

// 【補足】POST /live/setup のボディを部分更新オブジェクトへ変換する。指定されたキーだけを検証して
// update に詰め、undefined（未指定）の項目は変更しない（PATCH 的な意味論）。各項目の制約:
//   enabled: boolean / shortcut: 128 文字以内の文字列（Electron のアクセラレータ表記、空文字で解除）
//   apiKey: parseApiKeyMutation 参照 / model, voice: 空白でない 256 文字以内
//   endpoint: 2048 文字以内の文字列（空文字で既定に戻す。URL 形式の検証はコントローラー側）
// 1 項目も指定されていなければ 400。
// `['model', 'voice'] as const` で要素型が 'model' | 'voice' のリテラル型になり、update[field] への
// 代入が型安全になる。
function parseUpdate(body: Record<string, unknown>): LiveSetupUpdate {
  const update: LiveSetupUpdate = {};
  if (body['enabled'] !== undefined) {
    if (typeof body['enabled'] !== 'boolean') {
      throw new LiveSetupError(
        'enabled must be a boolean.',
        'invalid_live_enabled',
        400,
      );
    }
    update.enabled = body['enabled'];
  }
  if (body['shortcut'] !== undefined) {
    if (typeof body['shortcut'] !== 'string' || body['shortcut'].length > 128) {
      throw new LiveSetupError(
        'shortcut must be an Electron accelerator or an empty string.',
        'invalid_live_shortcut',
        400,
      );
    }
    update.shortcut = body['shortcut'];
  }
  if (body['apiKey'] !== undefined) {
    update.apiKey = parseApiKeyMutation(body['apiKey']);
  }
  for (const field of ['model', 'voice'] as const) {
    const value = body[field];
    if (value === undefined) continue;
    if (
      typeof value !== 'string' ||
      value.trim().length === 0 ||
      value.length > 256
    ) {
      throw new LiveSetupError(
        `${field} must be a non-empty string.`,
        'invalid_live_model',
        400,
      );
    }
    update[field] = value;
  }
  if (body['endpoint'] !== undefined) {
    const value = body['endpoint'];
    // Empty restores the default endpoint.
    // 空文字なら既定のエンドポイントに戻す。
    if (typeof value !== 'string' || value.length > 2048) {
      throw new LiveSetupError(
        'endpoint must be a URL, or empty for the default.',
        'invalid_live_endpoint',
        400,
      );
    }
    update.endpoint = value;
  }
  if (Object.keys(update).length === 0) {
    throw new LiveSetupError(
      'At least one Live Voice setting is required.',
      'empty_live_setup_update',
      400,
    );
  }
  return update;
}

export function registerLiveSetupRoutes(
  app: Application,
  deps: RegisterLiveSetupRoutesDeps,
): void {
  // 【補足】GET は読み取りのみなので mutate ゲートなし。POST 系はすべて strict な mutate ゲートを通す
  // （API キーの書き換えや外部プロセスの起動を伴うため、信頼された要求に限定する）。
  app.get('/live/setup', async (_req, res) => {
    try {
      res.status(200).json(await deps.controller.getStatus());
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/live/setup', deps.mutate({ strict: true }), async (req, res) => {
    try {
      res
        .status(200)
        .json(await deps.controller.update(parseUpdate(safeBody(req))));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post(
    '/live/setup/install',
    deps.mutate({ strict: true }),
    async (_req, res) => {
      try {
        res.status(200).json(await deps.controller.retryInstall());
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    '/live/setup/launch',
    deps.mutate({ strict: true }),
    async (_req, res) => {
      try {
        res.status(200).json(await deps.controller.launchHost());
      } catch (error) {
        sendError(res, error);
      }
    },
  );
}
