/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）の HTTP リクエストを OpenTelemetry のスパン・メトリクス・
// ログとして記録する Express ミドルウェア群。
// - daemonInboundTraceIdCaptureMiddleware: 認証より前にマウントされ、受信 `traceparent` から呼び出し元の
//   トレース ID を取得してアクセスログ（access-log.ts）用に保存する。serve/server.ts で app.use() される。
// - daemonTelemetryMiddleware: 既知のルートについてリクエストスパンを作り、所要時間・ステータスを記録する。
//   serve/server.ts で app.use() され、ワークスペース推定関数とダッシュボード用の記録関数を受け取る。
// - resolveDaemonTelemetryRoute: 実際のリクエストパスを、ID を含まない「ルートテンプレート名」に変換する
//   （メトリクスのラベルの種類数＝カーディナリティを抑えるため）。
// - setDaemonTelemetryWorkspace: ハンドラー内で確定したワークスペースをスパンに帰属させる
//   （serve/routes/session.ts から呼ばれる）。
// テレメトリの失敗が本来のリクエスト処理を壊さないよう、ほぼ全ての処理を try/catch で囲んでいる。
import { performance } from 'node:perf_hooks';
import {
  emitDaemonLog,
  extractDaemonHttpTraceContext,
  extractInboundTraceId,
  hashDaemonWorkspace,
  isTelemetrySdkInitialized,
  recordDaemonError,
  recordDaemonHttpRequest,
  recordDaemonHttpResponse,
  withDaemonRequestSpan,
} from '@qwen-code/qwen-code-core';
import { sanitizeLogText } from '@qwen-code/channel-base';
import type { NextFunction, Request, Response } from 'express';
import {
  CLIENT_ID_HEADER,
  CLIENT_ID_RE,
  getDeferredRuntimeRequestTiming,
  MAX_CLIENT_ID_LENGTH,
} from './request-helpers.js';
import {
  daemonInboundTraceIdContext,
  daemonTelemetryResponseContext,
  type InboundTraceIdResponse,
  type TelemetryResponse,
} from './telemetry-context.js';

export { getDaemonTelemetryInboundTraceId } from './telemetry-context.js';

// 【補足】ワークスペース帰属（どのワークスペースのリクエストとしてスパンに記録するか）の決め方。
// - handler_resolved: ルートハンドラー内でセッションからワークスペースを解決した後に
//   setDaemonTelemetryWorkspace() で設定する（ミドルウェア時点ではパスから分からないため）。
// - pre_resolved: ミドルウェアの resolveWorkspaceCwd(req) で事前に解決する。
type LegacySessionTelemetryAttribution = 'handler_resolved' | 'pre_resolved';

interface LegacySessionTelemetryRoute {
  method: 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';
  path: string;
  attribution: LegacySessionTelemetryAttribution;
  route: string;
}

// 【補足】旧来の（ワークスペース指定を含まない）`/session...` 系ルートの一覧。テンプレートの `:id` 等は
// パラメータとして扱われ、matchLegacySessionTelemetryRoute() で実パスと照合される。
// 末尾の `as const satisfies readonly LegacySessionTelemetryRoute[]` は、
// - `as const`: 各値をリテラル型（'POST' など）のまま読み取り専用として固定し、
// - `satisfies`: 型を広げずに「この型の条件を満たすか」だけをコンパイル時に検査する（TypeScript 4.9+）。
// Java でいえば不変リストの定数定義に、型チェックだけを付けたイメージ。
export const legacySessionTelemetryRoutes = [
  {
    method: 'POST',
    path: '/sessions/live-state',
    attribution: 'handler_resolved',
    route: 'POST /sessions/live-state',
  },
  {
    method: 'POST',
    path: '/sessions/recovery',
    attribution: 'handler_resolved',
    route: 'POST /sessions/recovery',
  },
  {
    method: 'POST',
    path: '/sessions/recovery/continue',
    attribution: 'handler_resolved',
    route: 'POST /sessions/recovery/continue',
  },
  {
    method: 'POST',
    path: '/sessions/catalog',
    attribution: 'handler_resolved',
    route: 'POST /sessions/catalog',
  },
  {
    method: 'POST',
    path: '/session',
    attribution: 'handler_resolved',
    route: 'POST /session',
  },
  {
    method: 'POST',
    path: '/session/:id/load',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/load',
  },
  {
    method: 'POST',
    path: '/session/:id/resume',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/resume',
  },
  {
    method: 'POST',
    path: '/session/:id/worktree-reset',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/worktree-reset',
  },
  {
    method: 'POST',
    path: '/session/:id/worktree-restore',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/worktree-restore',
  },
  {
    method: 'POST',
    path: '/session/:id/worktree-branch',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/worktree-branch',
  },
  {
    method: 'POST',
    path: '/session/:id/worktree-handoff',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/worktree-handoff',
  },
  {
    method: 'POST',
    path: '/session/:id/branch',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/branch',
  },
  {
    method: 'POST',
    path: '/session/:id/fork',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/fork',
  },
  {
    method: 'POST',
    path: '/session/:id/side-task',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/side-task',
  },
  {
    method: 'POST',
    path: '/session/:id/sub-sessions',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/sub-sessions',
  },
  {
    method: 'POST',
    path: '/session/:id/cd',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/cd',
  },
  {
    method: 'GET',
    path: '/session/:id/status',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/status',
  },
  {
    method: 'GET',
    path: '/session/:id/export',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/export',
  },
  {
    method: 'GET',
    path: '/session/:id/transcript',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/transcript',
  },
  {
    method: 'GET',
    path: '/session/:id/turn-index',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/turn-index',
  },
  {
    method: 'GET',
    path: '/session/:id/turns/:promptId/hooks',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/turns/:promptId/hooks',
  },
  {
    method: 'GET',
    path: '/session/:id/context',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/context',
  },
  {
    method: 'GET',
    path: '/session/:id/context-usage',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/context-usage',
  },
  {
    method: 'GET',
    path: '/session/:id/stats',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/stats',
  },
  {
    method: 'GET',
    path: '/session/:id/supported-commands',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/supported-commands',
  },
  {
    method: 'GET',
    path: '/session/:id/tasks',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/tasks',
  },
  {
    method: 'GET',
    path: '/session/:id/tasks/:taskId/runtime',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/tasks/:taskId/runtime',
  },
  {
    method: 'GET',
    path: '/session/:id/agents',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/agents',
  },
  {
    method: 'GET',
    path: '/session/:id/agent-trace',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/agent-trace',
  },
  {
    method: 'GET',
    path: '/session/:id/subagents/:subagentRef',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/subagents/:subagentRef',
  },
  {
    method: 'POST',
    path: '/session/:id/subagents/:subagentRef/cancel',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/subagents/:subagentRef/cancel',
  },
  {
    method: 'GET',
    path: '/session/:id/lsp',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/lsp',
  },
  {
    method: 'POST',
    path: '/session/:id/mcp-app/tools/call',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mcp-app/tools/call',
  },
  {
    method: 'GET',
    path: '/session/:id/retirements/:operationId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/retirements/:operationId',
  },
  {
    method: 'PUT',
    path: '/session/:id/retirements/:operationId',
    attribution: 'handler_resolved',
    route: 'PUT /session/:id/retirements/:operationId',
  },
  {
    method: 'GET',
    path: '/session/:id/resources',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/resources',
  },
  {
    method: 'GET',
    path: '/session/:id/hooks',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/hooks',
  },
  {
    method: 'GET',
    path: '/session/:id/artifacts',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/artifacts',
  },
  {
    method: 'GET',
    path: '/session/:id/artifacts/:artifactId/content',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/artifacts/:artifactId/content',
  },
  {
    method: 'POST',
    path: '/session/:id/artifacts',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/artifacts',
  },
  {
    method: 'DELETE',
    path: '/session/:id/artifacts/:artifactId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/artifacts/:artifactId',
  },
  {
    method: 'GET',
    path: '/session/:id/sources',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/sources',
  },
  {
    method: 'POST',
    path: '/session/:id/sources',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/sources',
  },
  {
    method: 'DELETE',
    path: '/session/:id/sources/:sourceId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/sources/:sourceId',
  },
  {
    method: 'GET',
    path: '/session/:id/generated-ui/state/:cardId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/generated-ui/state/:cardId',
  },
  {
    method: 'PUT',
    path: '/session/:id/generated-ui/state/:cardId',
    attribution: 'handler_resolved',
    route: 'PUT /session/:id/generated-ui/state/:cardId',
  },
  {
    method: 'POST',
    path: '/session/:id/tasks/:taskId/cancel',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/tasks/:taskId/cancel',
  },
  {
    method: 'POST',
    path: '/session/:id/tasks/:taskId/workflow-action',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/tasks/:taskId/workflow-action',
  },
  {
    method: 'GET',
    path: '/session/:id/saved-workflows/:name',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/saved-workflows/:name',
  },
  {
    method: 'POST',
    path: '/session/:id/goal',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/goal',
  },
  {
    method: 'GET',
    path: '/session/:id/goal',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/goal',
  },
  {
    method: 'POST',
    path: '/session/:id/goal/clear',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/goal/clear',
  },
  {
    method: 'POST',
    path: '/session/:id/continue',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/continue',
  },
  {
    method: 'POST',
    path: '/session/:id/attachment-uploads',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/attachment-uploads',
  },
  {
    method: 'POST',
    path: '/session/:id/attachment-uploads/:uploadId/chunks',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/attachment-uploads/:uploadId/chunks',
  },
  {
    method: 'POST',
    path: '/session/:id/attachment-uploads/:uploadId/complete',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/attachment-uploads/:uploadId/complete',
  },
  {
    method: 'DELETE',
    path: '/session/:id/attachment-uploads/:uploadId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/attachment-uploads/:uploadId',
  },
  {
    method: 'POST',
    path: '/session/:id/attachments',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/attachments',
  },
  {
    method: 'GET',
    path: '/session/:id/attachments',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/attachments',
  },
  {
    method: 'GET',
    path: '/session/:id/attachments/:attachmentId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/attachments/:attachmentId',
  },
  {
    method: 'DELETE',
    path: '/session/:id/attachments/:attachmentId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/attachments/:attachmentId',
  },
  {
    method: 'POST',
    path: '/session/:id/prompt',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/prompt',
  },
  {
    method: 'POST',
    path: '/session/:id/generate',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/generate',
  },
  {
    method: 'POST',
    path: '/session/:id/heartbeat',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/heartbeat',
  },
  {
    method: 'POST',
    path: '/session/:id/detach',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/detach',
  },
  {
    method: 'POST',
    path: '/session/:id/cancel',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/cancel',
  },
  {
    method: 'DELETE',
    path: '/session/:id',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id',
  },
  {
    method: 'POST',
    path: '/sessions/delete',
    attribution: 'handler_resolved',
    route: 'POST /sessions/delete',
  },
  {
    method: 'POST',
    path: '/sessions/archive',
    attribution: 'handler_resolved',
    route: 'POST /sessions/archive',
  },
  {
    method: 'POST',
    path: '/sessions/unarchive',
    attribution: 'handler_resolved',
    route: 'POST /sessions/unarchive',
  },
  {
    method: 'PATCH',
    path: '/session/:id/metadata',
    attribution: 'handler_resolved',
    route: 'PATCH /session/:id/metadata',
  },
  {
    method: 'PATCH',
    path: '/session/:id/organization',
    attribution: 'handler_resolved',
    route: 'PATCH /session/:id/organization',
  },
  {
    method: 'POST',
    path: '/session/:id/model',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/model',
  },
  {
    method: 'POST',
    path: '/session/:id/feedback',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/feedback',
  },
  {
    method: 'POST',
    path: '/session/:id/config-option',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/config-option',
  },
  {
    method: 'POST',
    path: '/session/:id/recap',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/recap',
  },
  {
    method: 'POST',
    path: '/session/:id/mod-row',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mod-row',
  },
  {
    method: 'POST',
    path: '/session/:id/btw',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/btw',
  },
  {
    method: 'POST',
    path: '/session/:id/btw/stream',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/btw/stream',
  },
  {
    method: 'DELETE',
    path: '/session/:id/btw/stream/:requestId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/btw/stream/:requestId',
  },
  {
    method: 'POST',
    path: '/session/:id/mid-turn-message',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mid-turn-message',
  },
  {
    method: 'POST',
    path: '/session/:id/mid-turn-messages/send-now',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/mid-turn-messages/send-now',
  },
  {
    method: 'DELETE',
    path: '/session/:id/mid-turn-messages/:messageId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/mid-turn-messages/:messageId',
  },
  {
    method: 'GET',
    path: '/session/:id/mid-turn-messages',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/mid-turn-messages',
  },
  {
    method: 'GET',
    path: '/session/:id/pending-prompts',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/pending-prompts',
  },
  {
    method: 'DELETE',
    path: '/session/:id/pending-prompts/:promptId',
    attribution: 'handler_resolved',
    route: 'DELETE /session/:id/pending-prompts/:promptId',
  },
  {
    method: 'GET',
    path: '/session/:id/turns/current',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/turns/current',
  },
  {
    method: 'GET',
    path: '/session/:id/turns/:promptId',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/turns/:promptId',
  },
  {
    method: 'POST',
    path: '/session/:id/shell',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/shell',
  },
  {
    method: 'GET',
    path: '/session/:id/message-groups',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/message-groups',
  },
  {
    method: 'POST',
    path: '/session/:id/messages/delete',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/messages/delete',
  },
  {
    method: 'GET',
    path: '/session/:id/rewind/snapshots',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/rewind/snapshots',
  },
  {
    method: 'POST',
    path: '/session/:id/rewind',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/rewind',
  },
  {
    method: 'POST',
    path: '/session/:id/approval-mode',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/approval-mode',
  },
  {
    method: 'POST',
    path: '/session/:id/language',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/language',
  },
  {
    method: 'POST',
    path: '/session/:id/permission/:requestId',
    attribution: 'handler_resolved',
    route: 'POST /session/:id/permission/:requestId',
  },
  {
    method: 'POST',
    path: '/permission/:requestId',
    attribution: 'pre_resolved',
    route: 'POST /permission/:requestId',
  },
  {
    method: 'GET',
    path: '/session/:id/events',
    attribution: 'handler_resolved',
    route: 'GET /session/:id/events',
  },
  {
    method: 'POST',
    path: '/session/:id/a2ui-action',
    attribution: 'pre_resolved',
    route: 'POST /session/:id/a2ui-action',
  },
] as const satisfies readonly LegacySessionTelemetryRoute[];

// 【補足】ルート解決結果。route はメトリクス/スパンに使うテンプレート名（例: 'GET /session/:id/status'）、
// sessionId / permissionRequestId はパスから取り出した ID（スパン属性用）。
interface ResolvedDaemonTelemetryRoute {
  route: string;
  sessionId?: string;
  permissionRequestId?: string;
  attribution?: LegacySessionTelemetryAttribution;
}

// 【補足】パスセグメントを URL デコードする。不正なエスケープ（例: `%E0%A4%A`）で例外が出たら元の文字列を返す。
function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// 【補足】リクエストを legacySessionTelemetryRoutes のテンプレートと照合する。
// 1. 末尾スラッシュを除き、先頭セグメントが session / sessions / permission 以外なら即 undefined（高速化）。
// 2. メソッドとセグメント数が一致するテンプレートについて、`:` で始まるセグメントはパラメータとして
//    取り出し（空文字は不一致）、それ以外は大文字小文字を無視して比較する。
// 3. 一致したら route 名と帰属方式、デコード済み sessionId を返す。permission ルートの requestId は
//    クライアント ID と同じ形式検査（長さ・正規表現）を通ったものだけをスパン属性に載せる。
function matchLegacySessionTelemetryRoute(
  method: string,
  requestPath: string,
): ResolvedDaemonTelemetryRoute | undefined {
  const path =
    requestPath.length > 1 && requestPath.endsWith('/')
      ? requestPath.slice(0, -1)
      : requestPath;
  const requestSegments = path.split('/').slice(1);
  const prefix = requestSegments[0]?.toLowerCase();
  if (
    prefix !== 'session' &&
    prefix !== 'sessions' &&
    prefix !== 'permission'
  ) {
    return undefined;
  }

  for (const entry of legacySessionTelemetryRoutes) {
    if (entry.method !== method) continue;
    const templateSegments = entry.path.split('/').slice(1);
    if (templateSegments.length !== requestSegments.length) continue;
    const params = new Map<string, string>();
    let matched = true;
    for (let index = 0; index < templateSegments.length; index += 1) {
      const templateSegment = templateSegments[index]!;
      const requestSegment = requestSegments[index]!;
      if (templateSegment.startsWith(':')) {
        if (requestSegment === '') {
          matched = false;
          break;
        }
        params.set(templateSegment.slice(1), requestSegment);
      } else if (
        templateSegment.toLowerCase() !== requestSegment.toLowerCase()
      ) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    const rawSessionId = params.get('id');
    const rawRequestId = params.get('requestId');
    const requestId =
      rawRequestId !== undefined ? decodePathSegment(rawRequestId) : undefined;
    return {
      route: entry.route,
      attribution: entry.attribution,
      ...(rawSessionId ? { sessionId: decodePathSegment(rawSessionId) } : {}),
      ...(entry.path.endsWith('/permission/:requestId') &&
      requestId !== undefined &&
      requestId.length <= MAX_CLIENT_ID_LENGTH &&
      CLIENT_ID_RE.test(requestId)
        ? { permissionRequestId: requestId }
        : {}),
    };
  }
  return undefined;
}

// 【補足】handler_resolved ルートのハンドラーが、解決したワークスペースの cwd をレスポンスのテレメトリ
// コンテキストに設定する。コンテキストはミドルウェアが handler_resolved ルートの場合だけ作るので、
// それ以外のルートでは何もしない（オプトインのゲート）。最初の設定のみ有効で上書きはしない。
// 設定した値はレスポンス完了時（finish）にハッシュ化されてスパン属性 `qwen-code.workspace.hash` になる。
export function setDaemonTelemetryWorkspace(
  res: Response,
  workspaceCwd: string,
): void {
  try {
    const context = (res as TelemetryResponse)[daemonTelemetryResponseContext];
    if (context && context.workspaceCwd === undefined) {
      context.workspaceCwd = workspaceCwd;
    }
  } catch {
    // Telemetry must not affect request handling.
    // テレメトリの失敗がリクエスト処理に影響してはならない（例外は握りつぶす）。
  }
}

// Route handlers are split across `routes/*.ts`; any added or renamed route
// that needs daemon telemetry must keep these patterns in sync.
//
// 日本語
// ルートハンドラーは `routes/*.ts` に分散している。デーモンテレメトリが必要なルートを追加・改名した場合は、
// ここのパターンも同期させること。
// 【補足】リクエストから「ルートテンプレート名」を求める。旧来の session 系ルート → ワークスペース付きの
// 各種ルート（`/workspaces/:workspace/...`）→ 単数形 `/workspace/...` の順に照合し、該当しなければ
// undefined（そのリクエストはテレメトリ対象外）。正規表現 `[^/]+` は「スラッシュ以外の 1 文字以上」で、
// パス中の 1 セグメントに一致する。
export function resolveDaemonTelemetryRoute(
  req: Request,
): ResolvedDaemonTelemetryRoute | undefined {
  const legacyRoute = matchLegacySessionTelemetryRoute(req.method, req.path);
  if (legacyRoute) return legacyRoute;
  const path = req.path.replace(/\/$/, '') || '/';
  if (req.method === 'GET' && path === '/daemon/status') {
    return { route: 'GET /daemon/status' };
  }
  if (req.method === 'GET' && /^\/workspace\/[^/]+\/sessions$/.test(path)) {
    return { route: 'GET /workspace/:id/sessions' };
  }
  if (req.method === 'GET' && /^\/workspaces\/[^/]+\/sessions$/.test(path)) {
    return { route: 'GET /workspace/:id/sessions' };
  }
  if (
    req.method === 'GET' &&
    /^\/workspaces\/[^/]+\/sessions\/live-state$/.test(path)
  ) {
    return { route: 'GET /workspaces/:workspace/sessions/live-state' };
  }
  if (req.method === 'GET' && /^\/workspace\/[^/]+\/session-info$/.test(path)) {
    return { route: 'GET /workspace/:id/session-info' };
  }
  if (
    req.method === 'GET' &&
    /^\/workspaces\/[^/]+\/session-info$/.test(path)
  ) {
    return { route: 'GET /workspace/:id/session-info' };
  }
  const workspaceArtifactCollection = path.match(
    /^\/workspaces\/[^/]+\/artifact-library(?:\/(query|delete))?$/,
  );
  if (
    workspaceArtifactCollection &&
    ((req.method === 'GET' && !workspaceArtifactCollection[1]) ||
      (req.method === 'POST' && workspaceArtifactCollection[1]))
  ) {
    return {
      route:
        `${req.method} /workspaces/:workspace/artifact-library` +
        (workspaceArtifactCollection[1]
          ? `/${workspaceArtifactCollection[1]}`
          : ''),
    };
  }
  const workspaceArtifactLibrary = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/artifact-library(\/[^/]+)?$/,
  );
  if (
    workspaceArtifactLibrary?.[1] &&
    ((req.method === 'GET' && !workspaceArtifactLibrary[2]) ||
      (req.method === 'DELETE' && workspaceArtifactLibrary[2]))
  ) {
    return {
      route:
        `${req.method} /workspaces/:workspace/session/:id/artifact-library` +
        (req.method === 'DELETE' ? '/:artifactId' : ''),
      sessionId: decodePathSegment(workspaceArtifactLibrary[1]),
    };
  }
  const workspaceTranscript = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/transcript$/,
  );
  if (workspaceTranscript?.[1] && req.method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/transcript',
      sessionId: decodePathSegment(workspaceTranscript[1]),
    };
  }
  const workspaceTurnIndex = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/turn-index$/,
  );
  if (workspaceTurnIndex?.[1] && req.method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/turn-index',
      sessionId: decodePathSegment(workspaceTurnIndex[1]),
    };
  }
  const workspaceTurnHooks = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/turns\/[^/]+\/hooks$/,
  );
  if (workspaceTurnHooks?.[1] && req.method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/turns/:promptId/hooks',
      sessionId: decodePathSegment(workspaceTurnHooks[1]),
    };
  }
  const workspaceToolCalls = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/tool-calls$/,
  );
  if (workspaceToolCalls?.[1] && req.method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/tool-calls',
      sessionId: decodePathSegment(workspaceToolCalls[1]),
    };
  }
  const workspaceExport = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/export$/,
  );
  if (workspaceExport?.[1] && req.method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/export',
      sessionId: decodePathSegment(workspaceExport[1]),
    };
  }
  const workspaceArchivedExport = path.match(
    /^\/workspaces\/[^/]+\/session\/([^/]+)\/archive\/export$/,
  );
  if (workspaceArchivedExport?.[1] && req.method === 'GET') {
    return {
      route: 'GET /workspaces/:workspace/session/:id/archive/export',
      sessionId: decodePathSegment(workspaceArchivedExport[1]),
    };
  }
  // 【補足】`/workspaces/<id>/xxx` 形式は、先頭を `/workspace` に置き換えて単数形と同じ名前で集計する
  // （GET /workspaces/abc/mcp → 'GET /workspace/mcp'）。
  const pluralWorkspacePrefix = /^\/workspaces\/[^/]+/;
  if (pluralWorkspacePrefix.test(path)) {
    const suffix = path.replace(pluralWorkspacePrefix, '/workspace');
    if (req.method === 'POST' && suffix === '/workspace/language') {
      return { route: 'POST /workspaces/:workspace/language' };
    }
    if (req.method === 'GET') {
      if (
        suffix === '/workspace/mcp' ||
        suffix === '/workspace/skills' ||
        suffix === '/workspace/tools' ||
        suffix === '/workspace/providers' ||
        suffix === '/workspace/env' ||
        suffix === '/workspace/preflight' ||
        suffix === '/workspace/hooks' ||
        suffix === '/workspace/settings' ||
        suffix === '/workspace/voice' ||
        suffix === '/workspace/permissions' ||
        suffix === '/workspace/trust' ||
        suffix === '/workspace/memory' ||
        suffix === '/workspace/agents'
      ) {
        return { route: `GET ${suffix}` };
      }
      if (/^\/workspace\/agents\/[^/]+$/.test(suffix)) {
        return { route: 'GET /workspace/agents/:agentType' };
      }
      if (suffix === '/workspace/file') return { route: 'GET /file' };
      if (suffix === '/workspace/file/bytes') {
        return { route: 'GET /file/bytes' };
      }
      if (suffix === '/workspace/stat') return { route: 'GET /stat' };
      if (suffix === '/workspace/list') return { route: 'GET /list' };
      if (suffix === '/workspace/glob') return { route: 'GET /glob' };
      if (/^\/workspace\/mcp\/[^/]+\/tools$/.test(suffix)) {
        return { route: 'GET /workspace/mcp/:server/tools' };
      }
      if (/^\/workspace\/mcp\/[^/]+\/resources$/.test(suffix)) {
        return { route: 'GET /workspace/mcp/:server/resources' };
      }
    }
    if (req.method === 'POST') {
      if (
        suffix === '/workspace/settings' ||
        suffix === '/workspace/settings/vision-bridge' ||
        suffix === '/workspace/voice' ||
        suffix === '/workspace/voice/transcribe' ||
        suffix === '/workspace/permissions' ||
        suffix === '/workspace/trust/request' ||
        suffix === '/workspace/trust/grant' ||
        suffix === '/workspace/init' ||
        suffix === '/workspace/reload' ||
        suffix === '/workspace/file/write' ||
        suffix === '/workspace/file/edit' ||
        suffix === '/workspace/file/upload' ||
        suffix === '/workspace/file/delete' ||
        suffix === '/workspace/mcp/servers' ||
        suffix === '/workspace/memory' ||
        suffix === '/workspace/agents' ||
        suffix === '/workspace/sessions/delete' ||
        suffix === '/workspace/sessions/archive' ||
        suffix === '/workspace/sessions/unarchive' ||
        suffix === '/workspace/session-groups'
      ) {
        return { route: `POST ${suffix}` };
      }
      if (/^\/workspace\/tools\/[^/]+\/enable$/.test(suffix)) {
        return { route: 'POST /workspace/tools/:name/enable' };
      }
      if (/^\/workspace\/mcp\/[^/]+\/restart$/.test(suffix)) {
        return { route: 'POST /workspace/mcp/:server/restart' };
      }
      if (/^\/workspace\/agents\/[^/]+$/.test(suffix)) {
        return { route: 'POST /workspace/agents/:agentType' };
      }
      if (
        /^\/workspace\/mcp\/[^/]+\/(approve|enable|disable|authenticate|clear-auth)$/.test(
          suffix,
        )
      ) {
        return {
          route: `POST /workspace/mcp/:server/${suffix.split('/').at(-1)}`,
        };
      }
    }
    if (
      req.method === 'DELETE' &&
      /^\/workspace\/mcp\/servers\/[^/]+$/.test(suffix)
    ) {
      return { route: 'DELETE /workspace/mcp/servers/:name' };
    }
    if (
      req.method === 'DELETE' &&
      /^\/workspace\/agents\/[^/]+$/.test(suffix)
    ) {
      return { route: 'DELETE /workspace/agents/:agentType' };
    }
    if (suffix === '/workspace/session-groups' && req.method === 'GET') {
      return { route: 'GET /workspace/session-groups' };
    }
    if (
      /^\/workspace\/session-groups\/[^/]+$/.test(suffix) &&
      req.method === 'PATCH'
    ) {
      return { route: 'PATCH /workspace/session-groups/:groupId' };
    }
    if (
      /^\/workspace\/session-groups\/[^/]+$/.test(suffix) &&
      req.method === 'DELETE'
    ) {
      return { route: 'DELETE /workspace/session-groups/:groupId' };
    }
  }
  if (req.method === 'POST' && path === '/workspace/init') {
    return { route: 'POST /workspace/init' };
  }
  if (req.method === 'POST' && path === '/workspace/setup-github') {
    return { route: 'POST /workspace/setup-github' };
  }
  if (req.method === 'POST' && path === '/workspace/reload') {
    return { route: 'POST /workspace/reload' };
  }
  if (req.method === 'POST' && path === '/language') {
    return { route: 'POST /language' };
  }
  const mcpRestart = path.match(/^\/workspace\/mcp\/([^/]+)\/restart$/);
  if (mcpRestart?.[1] && req.method === 'POST') {
    return { route: 'POST /workspace/mcp/:server/restart' };
  }
  if (req.method === 'POST' && path === '/workspace/mcp/servers') {
    return { route: 'POST /workspace/mcp/servers' };
  }
  const mcpDelete = path.match(/^\/workspace\/mcp\/servers\/([^/]+)$/);
  if (mcpDelete?.[1] && req.method === 'DELETE') {
    return { route: 'DELETE /workspace/mcp/servers/:name' };
  }
  if (req.method === 'POST' && path === '/workspace/auth/device-flow') {
    return { route: 'POST /workspace/auth/device-flow' };
  }
  const deviceFlowDelete = path.match(
    /^\/workspace\/auth\/device-flow\/([^/]+)$/,
  );
  if (deviceFlowDelete?.[1] && req.method === 'DELETE') {
    return { route: 'DELETE /workspace/auth/device-flow/:id' };
  }
  const toolEnable = path.match(/^\/workspace\/tools\/([^/]+)\/enable$/);
  if (toolEnable?.[1] && req.method === 'POST') {
    return { route: 'POST /workspace/tools/:name/enable' };
  }
  if (path === '/workspace/settings') {
    if (req.method === 'GET') return { route: 'GET /workspace/settings' };
    if (req.method === 'POST') return { route: 'POST /workspace/settings' };
  }
  if (path === '/workspace/permissions') {
    if (req.method === 'GET') return { route: 'GET /workspace/permissions' };
    if (req.method === 'POST') return { route: 'POST /workspace/permissions' };
  }
  if (path === '/workspace/trust') {
    if (req.method === 'GET') return { route: 'GET /workspace/trust' };
  }
  if (req.method === 'POST' && path === '/workspace/trust/request') {
    return { route: 'POST /workspace/trust/request' };
  }
  if (req.method === 'POST' && path === '/workspace/trust/grant') {
    return { route: 'POST /workspace/trust/grant' };
  }
  if (path === '/workspace/voice') {
    if (req.method === 'GET') return { route: 'GET /workspace/voice' };
    if (req.method === 'POST') return { route: 'POST /workspace/voice' };
  }
  if (req.method === 'POST' && path === '/workspace/voice/transcribe') {
    return { route: 'POST /workspace/voice/transcribe' };
  }
  return undefined;
}

// The rejected-traceparent breadcrumb is rate-limited like the access
// log: an attacker (or a broken client) can send invalid traceparent headers
// on every request, and an unbounded DEBUG emit per request would let
// crafted traffic flood the daemon log.
//
// 日本語
// 不正な traceparent を拒否した際の記録（パンくず＝breadcrumb ログ）はアクセスログと同様にレート制限する:
// 攻撃者（または壊れたクライアント）が毎リクエスト不正な traceparent ヘッダーを送れるため、リクエストごとに
// 無制限に DEBUG ログを出すと、細工したトラフィックでデーモンのログを溢れさせられてしまう。
// 【補足】トークンバケット方式: 最大 60 トークン（バースト）、毎秒 2 トークン補充。
const TRACEPARENT_BREADCRUMB_BURST = 60;
const TRACEPARENT_BREADCRUMB_REFILL_PER_SECOND = 2;

/**
 * Capture the caller trace id from a valid inbound `traceparent` header in
 * both telemetry modes. Mounted before auth, rate limiting, and body
 * parsing so the access log line of a request short-circuited at those
 * layers (401/429/400) — or one matching no route (404) — still joins the
 * caller's trace. The id is stored under its own symbol (see
 * telemetry-context.ts): creating the telemetry response context would
 * flip the handler-resolved workspace attribution gate.
 *
 * 日本語
 * 有効な受信 `traceparent` ヘッダーから呼び出し元のトレース ID を、テレメトリのどちらのモードでも取得する。
 * 認証・レート制限・ボディ解析より前にマウントされるため、それらの層で短絡されたリクエスト
 * （401/429/400）や、どのルートにも一致しないリクエスト（404）のアクセスログ行も呼び出し元のトレースと
 * 結び付けられる。ID は専用の Symbol の下に保存する（telemetry-context.ts 参照）: テレメトリのレスポンス
 * コンテキストを作ってしまうと、handler-resolved のワークスペース帰属ゲートが切り替わってしまうため。
 */
export function daemonInboundTraceIdCaptureMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  try {
    const inboundTraceId = extractInboundTraceId(req.headers);
    if (inboundTraceId !== undefined) {
      (res as InboundTraceIdResponse)[daemonInboundTraceIdContext] =
        inboundTraceId;
    }
  } catch {
    // Telemetry must not affect request handling.
    // テレメトリの失敗がリクエスト処理に影響してはならない（例外は握りつぶす）。
  }
  next();
}

// 【補足】テレメトリミドルウェアを生成するファクトリ関数（Express のミドルウェアは (req, res, next) 関数）。
// 処理の流れ:
// 1. resolveDaemonTelemetryRoute() で対象ルートか判定。対象外なら next() だけ呼んで終わる。
// 2. handler_resolved 以外のルート（pre_resolved や帰属指定のないルート）ならここでワークスペースを
//    解決し、ハッシュ化する（生のパスは送らない）。
// 3. クライアント ID ヘッダー、遅延ランタイム待ち時間、W3C トレースコンテキストを取得する。
// 4. withDaemonRequestSpan() でスパンを開き、その中で next() を呼んで後続ハンドラーを実行する。
// 5. レスポンスの 'finish' か 'close' イベント（どちらか先の 1 回だけ）でスパンとメトリクスを確定する。
// `.catch(next)` により、スパン処理中の例外は Express のエラーハンドラーへ渡される。
export function daemonTelemetryMiddleware(
  resolveWorkspaceCwd: (req: Request) => string | undefined,
  // Optional in-process sink for the Daemon Status dashboard's time-series
  // charts. Fed the same (durationMs, statusCode) already computed for OTel,
  // so it adds no extra measurement — just a second consumer. Only known
  // routes (those `resolveDaemonTelemetryRoute` matches) are counted, matching
  // the OTel counter's scope, so the "requests" line reflects daemon API
  // traffic rather than static-asset or unrouted noise.
  //
  // 日本語
  // Daemon Status ダッシュボードの時系列グラフ用の、任意のプロセス内記録先。OTel 用に既に計算した
  // （durationMs, statusCode）をそのまま渡すので、追加の計測はない — 単に 2 つ目の消費者が増えるだけ。
  // 既知のルート（`resolveDaemonTelemetryRoute` が一致するもの）のみを数え、OTel カウンターと範囲を揃える。
  // これにより「requests」の線は静的アセットやルート外のノイズではなく、デーモン API のトラフィックを表す。
  recordRequest?: (durationMs: number, statusCode: number) => void,
): (req: Request, res: Response, next: NextFunction) => void {
  // 【補足】cwd → ハッシュのキャッシュ（hashDaemonWorkspace の再計算を避ける）。ワークスペースのパスは
  // 個人情報を含み得るため、テレメトリにはハッシュ値のみを送る。
  const workspaceHashByCwd = new Map<string, string>();
  // The rejected-traceparent breadcrumb is rate-limited per middleware
  // instance like the access log: an attacker (or a broken client) can send
  // invalid traceparent headers on every request, and an unbounded DEBUG
  // emit per request would let crafted traffic flood the daemon log.
  //
  // 日本語
  // 不正な traceparent 拒否のパンくずログは、アクセスログと同様にミドルウェアインスタンスごとにレート制限する:
  // 攻撃者（または壊れたクライアント）は毎リクエスト不正な traceparent を送れるため、無制限に DEBUG ログを
  // 出すと細工したトラフィックでデーモンのログを溢れさせられる。
  // 【補足】acquireBreadcrumbToken() は経過時間に応じてトークンを補充し、1 個以上あれば消費して true を返す。
  // Math.max で時刻の逆行（単調でない値）に備えている。
  let breadcrumbTokens = TRACEPARENT_BREADCRUMB_BURST;
  let breadcrumbRefillBaseline = performance.now();
  const acquireBreadcrumbToken = (): boolean => {
    const now = Math.max(performance.now(), breadcrumbRefillBaseline);
    breadcrumbTokens = Math.min(
      TRACEPARENT_BREADCRUMB_BURST,
      breadcrumbTokens +
        ((now - breadcrumbRefillBaseline) / 1_000) *
          TRACEPARENT_BREADCRUMB_REFILL_PER_SECOND,
    );
    breadcrumbRefillBaseline = now;
    if (breadcrumbTokens < 1) return false;
    breadcrumbTokens -= 1;
    return true;
  };
  const resolveWorkspaceHash = (workspaceCwd: string): string => {
    const existing = workspaceHashByCwd.get(workspaceCwd);
    if (existing !== undefined) return existing;
    const workspaceHash = hashDaemonWorkspace(workspaceCwd);
    workspaceHashByCwd.set(workspaceCwd, workspaceHash);
    return workspaceHash;
  };

  return (req, res, next) => {
    const route = resolveDaemonTelemetryRoute(req);
    if (!route) {
      next();
      return;
    }
    const sessionId = route.sessionId;
    let workspaceHash: string | undefined;
    if (route.attribution !== 'handler_resolved') {
      try {
        const workspaceCwd = resolveWorkspaceCwd(req);
        if (workspaceCwd !== undefined) {
          workspaceHash = resolveWorkspaceHash(workspaceCwd);
        }
      } catch {
        // Telemetry must not affect request handling.
        // テレメトリの失敗がリクエスト処理に影響してはならない（例外は握りつぶす）。
      }
    }
    const rawClientId = req.get(CLIENT_ID_HEADER);
    const clientId =
      rawClientId !== undefined &&
      rawClientId !== '' &&
      rawClientId.length <= MAX_CLIENT_ID_LENGTH &&
      CLIENT_ID_RE.test(rawClientId)
        ? rawClientId
        : undefined;
    const deferredRuntime = getDeferredRuntimeRequestTiming(req);
    const startMs = deferredRuntime?.startedAt.getTime() ?? Date.now();
    // With telemetry on, extract the full W3C context (span parent + forced
    // sampling). The camelCase `traceId` access-log field is captured by
    // daemonInboundTraceIdCaptureMiddleware (mounted pre-auth) in both
    // modes, so one log query shape works for every deployment; with
    // telemetry on the span-derived snake_case prefix carries the same id
    // redundantly, while telemetry-off logs have it as their only carrier —
    // no telemetry config, no trace backend needed.
    //
    // 日本語
    // テレメトリが有効なら、W3C コンテキスト全体（スパンの親 + 強制サンプリング）を取り出す。キャメルケースの
    // `traceId` アクセスログフィールドは、認証前にマウントされた daemonInboundTraceIdCaptureMiddleware が
    // どちらのモードでも取得するので、どのデプロイでも同じ形のログクエリが使える。テレメトリ有効時はスパン由来の
    // スネークケースの接頭辞も同じ ID を重複して持ち、テレメトリ無効時のログではそれが唯一の担い手となる —
    // テレメトリ設定もトレース基盤も不要。
    let parentContext: ReturnType<typeof extractDaemonHttpTraceContext>;
    if (isTelemetrySdkInitialized()) {
      try {
        parentContext = extractDaemonHttpTraceContext(req.headers);
      } catch {
        // Telemetry must not affect request handling.
        // テレメトリの失敗がリクエスト処理に影響してはならない（例外は握りつぶす）。
        parentContext = undefined;
      }
      try {
        const inboundTraceparent = req.headers?.['traceparent'];
        if (
          !parentContext &&
          typeof inboundTraceparent === 'string' &&
          inboundTraceparent.length > 0 &&
          acquireBreadcrumbToken()
        ) {
          // Leave a breadcrumb when a present-but-invalid header is rejected,
          // so a broken cross-service join is diagnosable from daemon logs
          // alone instead of requiring a request replay. Traceparent carries
          // only trace-id/span-id/flags — no user content — so recording the
          // rejected value is privacy-safe and shows *why* the join failed.
          // sanitizeLogText truncates and also neutralizes control characters
          // so a crafted header cannot forge log structure.
          //
          // 日本語
          // 存在するが不正なヘッダーを拒否したときにパンくずを残し、サービス間の結合が壊れたことをリクエストを
          // 再現せずにデーモンのログだけで診断できるようにする。traceparent はトレース ID／スパン ID／フラグしか
          // 持たず利用者のコンテンツを含まないので、拒否した値を記録してもプライバシー上安全で、結合が失敗した
          // 「理由」を示せる。sanitizeLogText は切り詰めに加えて制御文字を無害化するので、細工したヘッダーで
          // ログの構造を偽造することはできない。
          emitDaemonLog(
            'Rejected invalid inbound traceparent header.',
            {
              'http.route': route.route,
              'http.request.header.traceparent': sanitizeLogText(
                inboundTraceparent,
                128,
              ),
            },
            {
              eventName: 'qwen-code.daemon.traceparent.invalid',
              severityNumber: 5, // SeverityNumber.DEBUG （OpenTelemetry のログ重要度 5 = DEBUG）
            },
          );
        }
      } catch {
        // Telemetry must not affect request handling (covers the log emit
        // AND the header sanitization above it).
        //
        // 日本語
        // テレメトリの失敗がリクエスト処理に影響してはならない（ログ出力と、その上のヘッダー無害化の両方を対象とする）。
      }
    }
    const telemetryRes = res as TelemetryResponse;
    // 【補足】handler_resolved ルートだけ空のコンテキストを作る（`??=` は「undefined/null のときだけ代入」）。
    // これがハンドラー内の setDaemonTelemetryWorkspace() を有効にするゲートになる。
    if (route.attribution === 'handler_resolved') {
      try {
        telemetryRes[daemonTelemetryResponseContext] ??= {};
      } catch {
        // Telemetry must not affect request handling.
        // テレメトリの失敗がリクエスト処理に影響してはならない（例外は握りつぶす）。
      }
    }
    void withDaemonRequestSpan(
      {
        method: req.method,
        route: route.route,
        ...(workspaceHash !== undefined ? { workspaceHash } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(route.permissionRequestId
          ? { permissionRequestId: route.permissionRequestId }
          : {}),
        ...(clientId ? { clientId } : {}),
        ...(parentContext ? { parentContext } : {}),
        ...(deferredRuntime?.waitMs !== undefined
          ? {
              startTime: deferredRuntime.startedAt,
              deferredRuntimeWaitMs: deferredRuntime.waitMs,
              deferredRuntimePath: deferredRuntime.path,
            }
          : {}),
      },
      async (span) =>
        await new Promise<void>((resolve, reject) => {
          let done = false;
          // 【補足】'finish'（正常送信完了）と 'close'（接続切断）の両方に登録するため、done フラグで 1 回だけ
          // 実行されるようにする。成功した SSE（GET /session/:id/events の 200）は長時間接続で所要時間が
          // 意味をなさないため、リクエスト時間のメトリクスから除外する。
          const finish = () => {
            if (done) return;
            done = true;
            try {
              const context = telemetryRes[daemonTelemetryResponseContext];
              delete telemetryRes[daemonTelemetryResponseContext];
              if (context?.workspaceCwd !== undefined) {
                span?.setAttribute(
                  'qwen-code.workspace.hash',
                  resolveWorkspaceHash(context.workspaceCwd),
                );
              }
            } catch {
              // Telemetry must not affect response or metrics settlement.
              // テレメトリの失敗がレスポンスやメトリクスの確定処理に影響してはならない。
            }
            recordDaemonHttpResponse(span, res.statusCode);
            const durationMs = Date.now() - startMs;
            const successfulSse =
              route.route === 'GET /session/:id/events' &&
              res.statusCode === 200 &&
              res.headersSent;
            if (!successfulSse) {
              recordDaemonHttpRequest(
                durationMs,
                route.route,
                res.statusCode,
                deferredRuntime?.path,
              );
            }
            // Exclude the dashboard's own status poll from the metrics-ring
            // request rate/latency, or the Requests chart shows a baseline of
            // ≥1/window with no external traffic (the dashboard counting itself)
            // — misleading an operator investigating load. OTel still counts it.
            //
            // 日本語
            // ダッシュボード自身のステータスポーリングを、メトリクスリングのリクエスト数／レイテンシから除外する。
            // さもないと外部トラフィックがなくても Requests グラフに 1 ウィンドウあたり 1 以上の基準線が出て
            // （ダッシュボードが自分自身を数えている）、負荷を調査する運用者を誤解させる。OTel 側では引き続き数える。
            // 【補足】コメントはステータスポーリングのみに触れているが、実装ではセッションのハートビート
            // （POST /session/:id/heartbeat）も除外している（【推測】定期的な生存通知も外部負荷ではないため）。
            if (
              !successfulSse &&
              route.route !== 'GET /daemon/status' &&
              route.route !== 'POST /session/:id/heartbeat'
            ) {
              recordRequest?.(durationMs, res.statusCode);
            }
            resolve();
          };
          res.once('finish', finish);
          res.once('close', finish);
          try {
            next();
          } catch (error) {
            recordDaemonError(span, error);
            reject(error);
          }
        }),
    ).catch(next);
  };
}
