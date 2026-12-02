/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import { safeBody } from '../server/request-helpers.js';
import { LiveUnavailableError } from '../live/live-host-coordinator.js';
import type { LiveHostCoordinator } from '../live/live-host-coordinator.js';
import { ConversationRuntimeOwnershipError } from '../conversations/conversation-runtime-errors.js';

// 【補足】このファイルの役割: Live Voice（リアルタイム音声対話）セッションの操作用 HTTP ルートを登録する。
//   GET  /live/status   : 現在の状態      POST /live/start : 直前の会話を再開して開始（'resume'）
//   POST /live/new      : 新しい会話で開始  POST /live/stop  : 停止
//   POST /live/mute     : マイク入力/音声出力のミュート切替
//   POST /live/shortcut : グローバルショートカットの変更と永続化
// 実処理は packages/cli/src/serve/live/live-host-coordinator.ts の LiveHostCoordinator
// （ネイティブ/ブラウザの Live Host との接続を管理する）が行う。
// 登録元は packages/cli/src/serve/server.ts（registerLiveRoutes 呼び出し）。
// 設定系（API キー等）は live-setup.ts 側で扱う。

// 【補足】persistShortcut は省略可能。設定の永続化機能（deps.persistSetting）がある構成でのみ
// server.ts から渡され、ユーザー設定ファイルへショートカットを書き込む。
export interface RegisterLiveRoutesDeps {
  coordinator: LiveHostCoordinator;
  mutate: (options?: { strict?: boolean }) => RequestHandler;
  persistShortcut?: (shortcut: string) => Promise<void>;
}

// 【補足】「Live が利用できない」系のエラーならレスポンスを送って true を返し、それ以外は false を返す
// （呼び出し側は false なら例外を再スローして Express の共通エラーハンドラに任せる）。
// - ConversationRuntimeOwnershipError: Conversations ランタイムの所有権の問題。独自のステータスと
//   retryable（再試行可能か）を返す
// - LiveUnavailableError: Host 未接続などで開始できない。503 とし、body の status に詳細状態を載せる
function sendUnavailable(res: Parameters<RequestHandler>[1], error: unknown) {
  if (error instanceof ConversationRuntimeOwnershipError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      retryable: error.retryable,
    });
    return true;
  }
  if (!(error instanceof LiveUnavailableError)) return false;
  res
    .status(503)
    .json({ error: error.message, code: error.code, status: error.status });
  return true;
}

export function registerLiveRoutes(
  app: Application,
  deps: RegisterLiveRoutesDeps,
): void {
  app.get('/live/status', (_req, res) => {
    res.status(200).json(deps.coordinator.getStatus());
  });

  // 【補足】start/new/stop/mute は非 strict の mutate ゲート（トークン未設定のローカル利用では素通し）。
  // ショートカット変更だけは設定ファイルを書き換えるため strict にしている。
  app.post('/live/start', deps.mutate(), async (_req, res) => {
    try {
      res.status(200).json(await deps.coordinator.requestStart('resume'));
    } catch (error) {
      if (sendUnavailable(res, error)) return;
      throw error;
    }
  });

  app.post('/live/new', deps.mutate(), async (_req, res) => {
    try {
      res.status(200).json(await deps.coordinator.requestStart('new'));
    } catch (error) {
      if (sendUnavailable(res, error)) return;
      throw error;
    }
  });

  app.post('/live/stop', deps.mutate(), (_req, res) => {
    res.status(200).json(deps.coordinator.stop());
  });

  app.post('/live/mute', deps.mutate(), (req, res) => {
    // 【補足】inputMuted / outputMuted の少なくとも一方が必要で、指定されたものは boolean でなければ 400。
    // 指定された項目だけを setMute へ渡す（未指定側の状態は変えない）。
    const body = safeBody(req);
    const inputMuted = body['inputMuted'];
    const outputMuted = body['outputMuted'];
    if (
      (inputMuted === undefined && outputMuted === undefined) ||
      (inputMuted !== undefined && typeof inputMuted !== 'boolean') ||
      (outputMuted !== undefined && typeof outputMuted !== 'boolean')
    ) {
      res.status(400).json({
        error:
          'At least one of `inputMuted` or `outputMuted` must be a boolean.',
        code: 'invalid_live_mute',
      });
      return;
    }
    res.status(200).json(
      deps.coordinator.setMute({
        ...(inputMuted !== undefined ? { inputMuted } : {}),
        ...(outputMuted !== undefined ? { outputMuted } : {}),
      }),
    );
  });

  app.post(
    '/live/shortcut',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const shortcut = safeBody(req)['shortcut'];
      if (typeof shortcut !== 'string' || shortcut.trim().length > 128) {
        res.status(400).json({
          error:
            '`shortcut` must be an Electron accelerator or an empty string.',
          code: 'invalid_live_shortcut',
        });
        return;
      }
      if (!deps.persistShortcut) {
        res.status(501).json({
          error: 'Live shortcut persistence is unavailable.',
          code: 'live_shortcut_persistence_unavailable',
        });
        return;
      }
      // 【補足】ショートカット変更の手順:
      //   1. 変更前の値を previous に退避
      //   2. coordinator.setShortcut で Host 側のグローバルショートカットを登録し直す
      //      （他アプリと衝突する等で失敗したら 409 と現在の状態を返す）
      //   3. 成功したら設定ファイルへ永続化。永続化に失敗したら Host 側を previous に戻して 500
      //      （実行中の状態と保存された設定がずれないようにするロールバック）
      const previous = deps.coordinator.getStatus().shortcut;
      try {
        const status = await deps.coordinator.setShortcut(shortcut);
        try {
          await deps.persistShortcut(status.shortcut);
        } catch {
          await deps.coordinator.setShortcut(previous);
          res.status(500).json({
            error: 'The Live shortcut could not be saved.',
            code: 'live_shortcut_persist_failed',
          });
          return;
        }
        res.status(200).json(status);
      } catch (error) {
        res.status(409).json({
          error:
            error instanceof Error
              ? error.message
              : 'The Live shortcut could not be changed.',
          code: 'live_shortcut_unavailable',
          status: deps.coordinator.getStatus(),
        });
      }
    },
  );
}
