/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「スタンドアロンセッション」（特定のプロジェクト／ワークスペースに属さない
// 単独の会話セッション）を操作する REST ルート群 `/standalone/...` を登録する。
// - GET  /standalone/session-options        作成時に選べるオプション（モデル等）の取得
// - POST /standalone/sessions               新規作成
// - GET  /standalone/sessions               一覧（カーソル方式のページング）
// - GET  /standalone/sessions/:id           1 件取得（作成中なら 202）
// - POST /standalone/sessions/:id/load|resume  履歴の読み込み・再開
// - POST /standalone/sessions/:id/repair-directory, PATCH .../metadata, GET .../export
// - POST /standalone/sessions/archive|unarchive|delete  一括操作
// ルートは入力検証と HTTP 応答の整形のみを行い、実処理は
// packages/cli/src/serve/conversations/standalone-session-service.ts（StandaloneSessionService）に委譲する。
// 登録元: packages/cli/src/serve/server.ts の registerStandaloneSessionRoutes(app, {...})。

import { parseSessionStartupConfig } from '@qwen-code/acp-bridge/sessionStartupConfig';
import {
  APPROVAL_MODES,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
  SESSION_TRANSCRIPT_MAX_LIMIT,
  type ApprovalMode,
  type SessionArchiveState,
} from '@qwen-code/qwen-code-core';
import type { Application, Request, RequestHandler, Response } from 'express';
import type {
  CreateStandaloneSessionRequest,
  CreatedStandaloneSession,
  RestoreStandaloneSessionOptions,
  RestoredStandaloneSession,
  StandaloneSessionService,
} from '../conversations/standalone-session-service.js';
import { omitSkillDetailsFromReplayArrays } from '../skill-details-redaction.js';
import { redactWorkflowsFromReplayArrays } from '../workflow-session-gate.js';
import type { SendBridgeError } from '../server/error-response.js';
import { InvalidCursorError } from '../server/session-list.js';
import {
  parseSessionExportFormat,
  sessionExportFormatValues,
} from '../server/session-export.js';
import { parseClientIdHeader, safeBody } from '../server/request-helpers.js';

// 【補足】一覧 API の 1 ページあたりの最大件数。
const MAX_PAGE_SIZE = 100;

// 【補足】server.ts から注入される依存関係。
// - mutate: 変更系ルートに付ける認可ミドルウェアの生成関数（packages/cli/src/serve/auth.ts の
//   createMutationGate()）。`{ strict: true }` を指定すると、トークン未設定のデーモンでも
//   信頼されないリクエストを 401 で拒否する。
// - isWorkspaceTrusted: 信頼されていない場合は応答からワークフロー情報を伏せる判断に使う。
export interface RegisterStandaloneSessionRoutesDeps {
  service: StandaloneSessionService;
  mutate: (options?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  isWorkspaceTrusted: () => boolean;
}

// 【補足】入力検証エラーを 400 の統一形式（code / errorKind / retryable）で返す。
function sendInvalidRequest(res: Response, message: string): void {
  res.status(400).json({
    error: message,
    code: 'invalid_request',
    errorKind: 'invalid_request',
    retryable: false,
  });
}

// 【補足】本文が JSON オブジェクトであることを確認して返す。本文なしは空オブジェクト扱い。
// 不正なら 400 を送信済みにして undefined を返す（呼び出し側は undefined なら即 return する、という規約）。
function objectBody(
  req: Request,
  res: Response,
): Record<string, unknown> | undefined {
  if (req.body === undefined) return {};
  if (
    typeof req.body !== 'object' ||
    req.body === null ||
    Array.isArray(req.body)
  ) {
    sendInvalidRequest(res, 'The request body must be a JSON object.');
    return undefined;
  }
  return safeBody(req);
}

function hasOnlyKeys(
  body: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(body).every((key) => allowedKeys.has(key));
}

// 【補足】本文が許可されたキーだけで構成されていることを確認する（未知のフィールドは 400）。
// タイプミスや未対応オプションを黙って無視せず、クライアントに明示的に知らせるための厳格な検証。
// 生の req.body と safeBody() 後の値の両方で確認している。safeBody()（../server/request-helpers.ts）は
// プロトタイプ汚染に使われる危険なキー（__proto__ など）を黙って除去するため、除去前の生の本文でも
// 未知キーとして検出し拒否する目的と考えられる【推測】。
function requireExactBody(
  req: Request,
  res: Response,
  allowed: readonly string[],
): Record<string, unknown> | undefined {
  if (
    req.body !== undefined &&
    typeof req.body === 'object' &&
    req.body !== null &&
    !Array.isArray(req.body) &&
    !hasOnlyKeys(req.body as Record<string, unknown>, allowed)
  ) {
    sendInvalidRequest(res, 'The request body contains unknown fields.');
    return undefined;
  }
  const body = objectBody(req, res);
  if (!body) return undefined;
  if (!hasOnlyKeys(body, allowed)) {
    sendInvalidRequest(res, 'The request body contains unknown fields.');
    return undefined;
  }
  return body;
}

// 【補足】承認モード（ツール実行時にユーザー確認を求めるかどうかの方針）を検証する。
// 戻り値の 3 状態: undefined = 未指定、null = 不正値、それ以外 = 有効な ApprovalMode。
// null と undefined を意味的に使い分けるのは TypeScript でよく見るパターン（Java の Optional では表せない）。
function parseApprovalMode(value: unknown): ApprovalMode | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' &&
    APPROVAL_MODES.includes(value as ApprovalMode)
    ? (value as ApprovalMode)
    : null;
}

// 【補足】load / resume 用のオプションを検証する。
// - historyPageSize: 返す履歴の件数（1〜SESSION_TRANSCRIPT_MAX_LIMIT）
// - liveReplayMode / compactedReplayMode: 再生する履歴を全文（full）か要約（summary）にするか
// - hideInheritedHistory: 引き継いだ（フォーク元などの【推測】）履歴を隠すか
// - approvalMode: 復元後のセッションに適用する承認モード（parseApprovalMode で検証）
// - clientId: X-Qwen-Client-Id ヘッダー（不正なら parseClientIdHeader が 400 を送って null を返す）
function parseRestoreOptions(
  req: Request,
  res: Response,
): RestoreStandaloneSessionOptions | undefined {
  const body = requireExactBody(req, res, [
    'historyPageSize',
    'liveReplayMode',
    'compactedReplayMode',
    'hideInheritedHistory',
    'approvalMode',
  ]);
  if (!body) return undefined;
  const clientId = parseClientIdHeader(req, res);
  if (clientId === null) return undefined;
  const historyPageSize = body['historyPageSize'];
  if (
    historyPageSize !== undefined &&
    (!Number.isSafeInteger(historyPageSize) ||
      (historyPageSize as number) < 1 ||
      (historyPageSize as number) > SESSION_TRANSCRIPT_MAX_LIMIT)
  ) {
    sendInvalidRequest(
      res,
      `\`historyPageSize\` must be between 1 and ${SESSION_TRANSCRIPT_MAX_LIMIT}.`,
    );
    return undefined;
  }
  const liveReplayMode = body['liveReplayMode'];
  if (
    liveReplayMode !== undefined &&
    liveReplayMode !== 'full' &&
    liveReplayMode !== 'summary'
  ) {
    sendInvalidRequest(res, '`liveReplayMode` must be `full` or `summary`.');
    return undefined;
  }
  const compactedReplayMode = body['compactedReplayMode'];
  if (
    compactedReplayMode !== undefined &&
    compactedReplayMode !== 'full' &&
    compactedReplayMode !== 'summary'
  ) {
    sendInvalidRequest(
      res,
      '`compactedReplayMode` must be `full` or `summary`.',
    );
    return undefined;
  }
  const hideInheritedHistory = body['hideInheritedHistory'];
  if (
    hideInheritedHistory !== undefined &&
    typeof hideInheritedHistory !== 'boolean'
  ) {
    sendInvalidRequest(res, '`hideInheritedHistory` must be a boolean.');
    return undefined;
  }
  const approvalMode = parseApprovalMode(body['approvalMode']);
  if (approvalMode === null) {
    sendInvalidRequest(res, '`approvalMode` must be a known approval mode.');
    return undefined;
  }
  return {
    ...(clientId !== undefined ? { clientId } : {}),
    ...(historyPageSize !== undefined
      ? { historyPageSize: historyPageSize as number }
      : {}),
    ...(liveReplayMode !== undefined ? { liveReplayMode } : {}),
    ...(compactedReplayMode !== undefined ? { compactedReplayMode } : {}),
    ...(hideInheritedHistory !== undefined ? { hideInheritedHistory } : {}),
    ...(approvalMode !== undefined ? { approvalMode } : {}),
  };
}

// 【補足】一括操作用の sessionIds（1〜100 件の文字列配列）を検証する。
function parseBatchSessionIds(
  req: Request,
  res: Response,
): string[] | undefined {
  const body = requireExactBody(req, res, ['sessionIds']);
  if (!body) return undefined;
  const sessionIds = body['sessionIds'];
  if (
    !Array.isArray(sessionIds) ||
    sessionIds.length < 1 ||
    sessionIds.length > 100 ||
    !sessionIds.every((sessionId) => typeof sessionId === 'string')
  ) {
    sendInvalidRequest(
      res,
      '`sessionIds` must contain between 1 and 100 session id strings.',
    );
    return undefined;
  }
  return sessionIds;
}

// 【補足】一覧取得のクエリ（cursor / size / archiveState / sortBy）を検証する。
// 併せて、クライアントが切断したら一覧処理を中断できるよう AbortSignal を作って返す。
function parseListOptions(
  req: Request,
  res: Response,
):
  | {
      sortBy?: 'updatedAt' | 'lastUserPromptAt';
      cursor?: string;
      size?: number;
      archiveState?: SessionArchiveState;
      signal: AbortSignal;
    }
  | undefined {
  if (
    !Object.keys(req.query).every((key) =>
      ['cursor', 'size', 'archiveState', 'sortBy'].includes(key),
    )
  ) {
    sendInvalidRequest(res, 'The request query contains unknown fields.');
    return undefined;
  }
  const sortBy = req.query['sortBy'];
  if (
    sortBy !== undefined &&
    sortBy !== 'updatedAt' &&
    sortBy !== 'lastUserPromptAt'
  ) {
    sendInvalidRequest(
      res,
      '`sortBy` must be `updatedAt` or `lastUserPromptAt`.',
    );
    return undefined;
  }
  const cursor = req.query['cursor'];
  if (
    cursor !== undefined &&
    (typeof cursor !== 'string' || cursor.length === 0)
  ) {
    sendInvalidRequest(res, '`cursor` must be a non-empty string.');
    return undefined;
  }
  const rawSize = req.query['size'];
  let size: number | undefined;
  if (rawSize !== undefined) {
    if (typeof rawSize !== 'string' || !/^\d+$/u.test(rawSize)) {
      sendInvalidRequest(res, '`size` must be an integer between 1 and 100.');
      return undefined;
    }
    size = Number(rawSize);
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
      sendInvalidRequest(res, '`size` must be an integer between 1 and 100.');
      return undefined;
    }
  }
  const archiveState = req.query['archiveState'];
  if (
    archiveState !== undefined &&
    archiveState !== 'active' &&
    archiveState !== 'archived'
  ) {
    sendInvalidRequest(res, '`archiveState` must be `active` or `archived`.');
    return undefined;
  }
  // 【補足】クライアント切断で一覧処理を中断するための AbortController。下の close ハンドラでは
  // writableFinished が false のまま close した＝応答を送り切る前に接続が切れた、と判定して abort() する。
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('aborted', abort);
  res.once('close', () => {
    if (!res.writableFinished) abort();
  });
  return {
    ...(sortBy !== undefined ? { sortBy } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(archiveState !== undefined ? { archiveState } : {}),
    signal: controller.signal,
  };
}

export function registerStandaloneSessionRoutes(
  app: Application,
  deps: RegisterStandaloneSessionRoutesDeps,
): void {
  // 【補足】各ルートの共通ラッパー。operation で投げられた例外を sendBridgeError() で HTTP エラーに変換する
  // （ルート名とセッション ID をログ・応答の文脈として渡す）。
  const handle = async (
    route: string,
    req: Request,
    res: Response,
    operation: () => Promise<void>,
  ): Promise<void> => {
    try {
      await operation();
    } catch (error) {
      deps.sendBridgeError(res, error, {
        route,
        ...(req.params['id'] ? { sessionId: req.params['id'] } : {}),
      });
    }
  };

  app.get('/standalone/session-options', (req, res) =>
    handle('GET /standalone/session-options', req, res, async () => {
      if (Object.keys(req.query).length > 0) {
        sendInvalidRequest(res, 'The request query contains unknown fields.');
        return;
      }
      res.status(200).json(await deps.service.getOptions());
    }),
  );

  app.post('/standalone/sessions', deps.mutate({ strict: true }), (req, res) =>
    handle('POST /standalone/sessions', req, res, async () => {
      const body = requireExactBody(req, res, [
        'sessionId',
        'modelServiceId',
        'startupConfig',
        'approvalMode',
      ]);
      if (!body) return;
      if (typeof body['sessionId'] !== 'string') {
        sendInvalidRequest(res, '`sessionId` must be an RFC UUID v1-v5.');
        return;
      }
      if (
        body['modelServiceId'] !== undefined &&
        (typeof body['modelServiceId'] !== 'string' ||
          body['modelServiceId'].length === 0 ||
          body['modelServiceId'].length > MAX_CRON_TASK_ROUTING_ID_LENGTH)
      ) {
        sendInvalidRequest(
          res,
          `\`modelServiceId\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters.`,
        );
        return;
      }
      const startupConfig = parseSessionStartupConfig(
        body['startupConfig'],
        body,
      );
      const approvalMode = parseApprovalMode(body['approvalMode']);
      if (approvalMode === null) {
        sendInvalidRequest(
          res,
          '`approvalMode` must be a known approval mode.',
        );
        return;
      }
      const request: CreateStandaloneSessionRequest = {
        sessionId: body['sessionId'],
        ...(startupConfig ? { startupConfig } : {}),
        ...(body['modelServiceId'] !== undefined
          ? { modelServiceId: body['modelServiceId'] as string }
          : {}),
        ...(approvalMode !== undefined ? { approvalMode } : {}),
      };
      // 【補足】作成処理中にクライアントが切断した場合の後始末。clientId 付きで作成された場合は
      // セッションにこのクライアントが接続（attach）された状態になっているので、応答を受け取れなかった
      // クライアントを detach する（service.cleanupDisconnectedCreate() → bridge.detachClient()）。
      // clientId が無ければ responseSession は設定されず、後始末も行わない。失敗時は 1 回だけ再試行し、`??=` で同時に複数回
      // 走らないようにする（Promise を共有）。失敗したら cleanup を undefined に戻して次回再試行できるようにする。
      let disconnected = req.aborted;
      let responseSession: CreatedStandaloneSession | undefined;
      let cleanup: Promise<void> | undefined;
      const cleanupResponseSession = (): Promise<void> | undefined => {
        if (!responseSession) return undefined;
        const created = responseSession;
        cleanup ??= (async () => {
          try {
            await deps.service.cleanupDisconnectedCreate(created);
          } catch {
            await deps.service.cleanupDisconnectedCreate(created);
          }
        })().catch((error: unknown) => {
          cleanup = undefined;
          throw error;
        });
        return cleanup;
      };
      const markDisconnected = () => {
        disconnected = true;
        void cleanupResponseSession()?.catch(() => undefined);
      };
      req.once('aborted', markDisconnected);
      res.once('close', () => {
        if (!res.writableFinished) markDisconnected();
      });
      const created = await deps.service.create(request);
      if (created.session.clientId !== undefined) {
        responseSession = created;
      }
      if (disconnected || !res.writable || res.destroyed) {
        await cleanupResponseSession()?.catch(() => undefined);
        return;
      }
      res.status(200).json({
        ...created.session,
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: created.projectlessOutputDirectory,
        workingDirectory: created.workingDirectory,
      });
    }),
  );

  app.get('/standalone/sessions', (req, res) =>
    handle('GET /standalone/sessions', req, res, async () => {
      const options = parseListOptions(req, res);
      if (!options) return;
      try {
        const result = await deps.service.list(options);
        options.signal.throwIfAborted();
        if (res.destroyed || !res.writable) return;
        res.status(200).json(result);
      } catch (error) {
        if (options.signal.aborted || res.destroyed) return;
        if (error instanceof InvalidCursorError) {
          res.status(400).json({
            error: error.message,
            code: 'invalid_cursor',
          });
          return;
        }
        throw error;
      }
    }),
  );

  app.get('/standalone/sessions/:id', (req, res) =>
    handle('GET /standalone/sessions/:id', req, res, async () => {
      const result = await deps.service.get(req.params['id'] ?? '');
      // 【補足】まだ作成中（{ state: 'creating' }）なら 202 Accepted、作成済みなら 200 を返す。
      res.status('state' in result ? 202 : 200).json(result);
    }),
  );

  // 【補足】load と resume は同じ検証・後始末の流れなので、ループで 2 ルートを登録する。
  // `deps.service[action](...)` はメソッド名を変数で指定した呼び出し（ブラケット記法）。
  // 作成時と同様に、切断されたら復元で attach したクライアントを detach する。
  // 応答では SDK 向けにスキル詳細を省き、信頼されていないワークスペースならワークフロー情報も伏せる。
  for (const action of ['load', 'resume'] as const) {
    app.post(
      `/standalone/sessions/:id/${action}`,
      deps.mutate({ strict: true }),
      (req, res) =>
        handle(
          `POST /standalone/sessions/:id/${action}`,
          req,
          res,
          async () => {
            const options = parseRestoreOptions(req, res);
            if (!options) return;
            let disconnected = req.aborted;
            const responseState: {
              restored?: RestoredStandaloneSession;
            } = {};
            let cleanup: Promise<void> | undefined;
            const cleanupRestore = (): Promise<void> | undefined => {
              const response = responseState.restored;
              if (!response) return undefined;
              cleanup ??= (async () => {
                try {
                  await deps.service.cleanupDisconnectedRestore(response);
                } catch {
                  await deps.service.cleanupDisconnectedRestore(response);
                }
              })().catch((error: unknown) => {
                cleanup = undefined;
                throw error;
              });
              return cleanup;
            };
            const markDisconnected = () => {
              disconnected = true;
              void cleanupRestore()?.catch(() => undefined);
            };
            req.once('aborted', markDisconnected);
            res.once('close', () => {
              if (!res.writableFinished) markDisconnected();
            });
            const restored = await deps.service[action](
              req.params['id'] ?? '',
              options,
            );
            responseState.restored = restored;
            if (disconnected || !res.writable || res.destroyed) {
              await cleanupRestore()?.catch(() => undefined);
              return;
            }
            const shaped = omitSkillDetailsFromReplayArrays(restored);
            res
              .status(200)
              .json(
                deps.isWorkspaceTrusted()
                  ? shaped
                  : redactWorkflowsFromReplayArrays(shaped),
              );
          },
        ),
    );
  }

  app.post(
    '/standalone/sessions/:id/repair-directory',
    deps.mutate({ strict: true }),
    (req, res) =>
      handle(
        'POST /standalone/sessions/:id/repair-directory',
        req,
        res,
        async () => {
          const body = requireExactBody(req, res, []);
          if (!body) return;
          res
            .status(200)
            .json(await deps.service.repairDirectory(req.params['id'] ?? ''));
        },
      ),
  );

  app.patch(
    '/standalone/sessions/:id/metadata',
    deps.mutate({ strict: true }),
    (req, res) =>
      handle('PATCH /standalone/sessions/:id/metadata', req, res, async () => {
        const body = requireExactBody(req, res, ['displayName']);
        if (!body) return;
        if (typeof body['displayName'] !== 'string') {
          sendInvalidRequest(res, '`displayName` must be a string.');
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        res
          .status(200)
          .json(
            await deps.service.rename(
              req.params['id'] ?? '',
              body['displayName'],
              clientId,
            ),
          );
      }),
  );

  app.get('/standalone/sessions/:id/export', (req, res) =>
    handle('GET /standalone/sessions/:id/export', req, res, async () => {
      if (!Object.keys(req.query).every((key) => key === 'format')) {
        sendInvalidRequest(res, 'The request query contains unknown fields.');
        return;
      }
      const format = parseSessionExportFormat(req.query['format']);
      if (!format) {
        sendInvalidRequest(
          res,
          `\`format\` must be one of ${sessionExportFormatValues().join(', ')}.`,
        );
        return;
      }
      const exported = await deps.service.export(
        req.params['id'] ?? '',
        format,
      );
      res.set('Content-Type', exported.mimeType);
      // 【補足】Content-Disposition: attachment でブラウザにファイルとしてダウンロードさせる。
      res.set(
        'Content-Disposition',
        `attachment; filename="${exported.filename}"`,
      );
      res.status(200).send(exported.content);
    }),
  );

  // 【補足】一括操作（アーカイブ / アーカイブ解除 / 削除）の 3 ルートを同じ形で登録する。
  const registerBatch = (action: 'archive' | 'unarchive' | 'delete'): void => {
    app.post(
      `/standalone/sessions/${action}`,
      deps.mutate({ strict: true }),
      (req, res) =>
        handle(`POST /standalone/sessions/${action}`, req, res, async () => {
          const sessionIds = parseBatchSessionIds(req, res);
          if (!sessionIds) return;
          res.status(200).json(await deps.service[action](sessionIds));
        }),
    );
  };
  registerBatch('archive');
  registerBatch('unarchive');
  registerBatch('delete');
}
