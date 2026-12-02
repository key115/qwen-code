/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Application, NextFunction, Request, Response } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { sendGenerationClosedError } from '../workspace-route-runtime.js';
import { sendJsonBodyParserError } from './request-helpers.js';

// 【補足】このファイルの役割: qwen serve の Express アプリに対する
// 「JSON ボディパーサー」と「最終エラーハンドラー」の 2 つのミドルウェア登録関数を提供する。
// どちらも packages/cli/src/serve/server.ts から呼ばれる:
//   - installJsonBodyParser(app): 認証・レート制限ミドルウェアの後に登録
//   - installFinalErrorHandler(app): 全ルート登録の最後に登録（Express ではエラーハンドラーは
//     最後に置かないと、後続ルートで起きたエラーを拾えない）
// 【補足】Express の「エラーハンドラー」は引数が 4 つ（err, req, res, next）のミドルウェアとして
// 識別される。引数の数で役割が変わるのは Java のサーブレットフィルターには無い Express 固有の約束事。

// 【補足】全ルート共通の JSON ボディパーサー（上限 10MB）を登録する。
// 例外: 添付ファイル系の POST（/session/:id/attachments、/session/:id/attachment-uploads、
// /session/:id/attachment-uploads/:uploadId/chunks）はここでパースせずに素通しする。
// これらは packages/cli/src/serve/routes/session.ts 側でルート固有のパーサー
// （express.raw でバイナリを受ける、または小さい上限の express.json）を使うため、
// 共通パーサーが先にボディを消費・拒否してしまうのを避ける必要がある。
export function installJsonBodyParser(app: Application): void {
  const parseJson = express.json({ limit: '10mb' });
  app.use((req, res, next) => {
    if (
      req.method === 'POST' &&
      /^\/session\/[^/]+\/(?:attachments|attachment-uploads(?:\/[^/]+\/chunks)?)\/?$/i.test(
        req.path,
      )
    ) {
      next();
      return;
    }
    parseJson(req, res, next);
  });
  // 【補足】パーサー直後のエラーハンドラー。不正 JSON（400）やサイズ超過（413）を
  // sendJsonBodyParserError()（./request-helpers.ts）がクライアント向けの明確なエラーに変換する。
  // それ以外のエラーは next(err) で後段（最終的には installFinalErrorHandler）へ回す。
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (sendJsonBodyParserError(res, err)) return;
    next(err);
  });
}

// 【補足】URL パスのパーセントエンコーディングが壊れている（例: `/session/%E0%A4%A`）と、
// Express のルートパラメータ decode で URIError が投げられ、status/statusCode に 400 が付く。
// その場合を 500 ではなく 400 として扱うための判定。`as { status?: unknown }` は型アサーション
// （Java のキャストに近いが実行時チェックは無い）で、Error に無いプロパティを読むために使う。
function isMalformedRouteEncoding(err: unknown): boolean {
  if (!(err instanceof URIError)) return false;
  const status = (err as { status?: unknown; statusCode?: unknown }).status;
  const statusCode = (err as { statusCode?: unknown }).statusCode;
  return status === 400 || statusCode === 400;
}

// 【補足】最終（キャッチオール）エラーハンドラー。判定順:
//   1. JSON パースエラー → 400/413
//   2. 生成処理（generation）が閉じられたエラー → sendGenerationClosedError()
//      （../workspace-route-runtime.ts。ワークスペースランタイム利用不可として応答）
//   3. 壊れた URL エンコーディング → 400 invalid_request
//   4. それ以外 → stderr にスタックを出し、まだヘッダー未送信なら 500 を返す
// headersSent のチェックは、ストリーミング応答の途中で例外が起きた場合に二重送信で
// さらに例外を起こさないため。内部のスタックはクライアントには返さない（情報漏えい防止）。
export function installFinalErrorHandler(app: Application): void {
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (sendJsonBodyParserError(res, err)) return;
    if (sendGenerationClosedError(res, err)) return;
    if (isMalformedRouteEncoding(err)) {
      res.status(400).json({
        error: 'Malformed URL encoding',
        code: 'invalid_request',
      });
      return;
    }
    writeStderrLine(
      `qwen serve: unhandled error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
    );
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error' });
    }
  });
}
