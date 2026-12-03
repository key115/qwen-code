/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./error-response.ts の sendBridgeError()（qwen serve デーモンの HTTP ルートで
// 発生した例外を「HTTP ステータス + JSON 本文（error/code/…）」へ変換して返す共通関数）の単体テスト。
// 呼び出し元は packages/cli/src/serve/routes/session.ts・standalone-sessions.ts・
// workspace-runtime-stop.ts など多数のルート。クライアント（Web Shell や SDK）は code/errorKind/retryable を
// 見て再試行や画面表示を決めるため、ここで「公開契約」としてのマッピングを固定している。
// 検証の観点:
//   - エラー種別（クラス、または ACP の RequestError の data.errorKind）ごとのステータスと本文
//   - JSON-RPC 経由で直列化され（クラス情報が失われ）たエラーでも同じ結果になること
//   - 内部の詳細（パス、ロック情報、cause）をクライアントへ漏らさないこと
//   - Retry-After ヘッダー、デーモンログ（warn/error）の出し分け、OpenTelemetry スパンへの例外記録
import type { Response } from 'express';
import { trace, type Span } from '@opentelemetry/api';
import { RequestError } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  AcpChildCapacityExceededError,
  ManagedSessionBranchUnsupportedError,
  McpAuthenticationInProgressError,
  RequestedSessionIdRejectedError,
  SessionNotFoundError,
  SystemOverloadedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import { SessionExecutionEngineError } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import {
  InvalidSessionTranscriptTurnAnchorError,
  SessionIdCaseConflictError,
  SessionSourceError,
  SessionTranscriptChangedError,
  SessionWriterConflictError,
  SessionWriterLostError,
  SessionWriterUnavailableError,
} from '@qwen-code/qwen-code-core';
import type { DaemonLogger } from '../daemon-logger.js';
import { SessionAttachmentUploadError } from '@qwen-code/acp-bridge/sessionAttachments';
import {
  WorkspaceRuntimeInitializationError,
  WorkspaceRuntimeStillStartingError,
} from '../workspace-runtime-coordinator.js';
import { sendBridgeError } from './error-response.js';
import {
  SessionArtifactLibraryError,
  SessionStorageEntryError,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { DaemonDrainingError } from './session-archive.js';
import {
  BridgeTimeoutError,
  WorkspaceDrainingError,
} from '../acp-session-bridge.js';
import { StandaloneSessionServiceError } from '../conversations/standalone-session-service.js';
import { ConversationRuntimeOwnershipError } from '../conversations/conversation-runtime-errors.js';

// 【補足】Express の Response の偽物。set/status/json を vi.fn() にし、それぞれ自分自身を返すことで
// `res.status(500).json({...})` のようなメソッドチェーンを可能にする。テストでは status と json の
// 引数、Retry-After 用の set の呼び出し有無を検証する。
function responseMock(): {
  response: Response;
  set: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
} {
  const set = vi.fn();
  const status = vi.fn();
  const json = vi.fn();
  const response = { set, status, json };
  set.mockReturnValue(response);
  status.mockReturnValue(response);
  json.mockReturnValue(response);
  return { response: response as unknown as Response, set, status, json };
}

// 【補足】作業ディレクトリ変更（POST /session/:id/cd）で、指定パスが存在しない・ワークスペース外の場合の扱い。
describe('session cd errors', () => {
  // 【補足】cd ルートの文脈では、パス検証エラーを 400 + code（directory_not_found / containment_violation）+ path に変換する。
  // it.each は Java の JUnit @ParameterizedTest に相当し、配列の各値でテストを繰り返す（%s に値が入る）。
  it.each(['directory_not_found', 'containment_violation'])(
    'maps %s to a path validation response',
    (errorKind) => {
      const { response, status, json } = responseMock();
      const targetPath = '/outside/workspace';
      sendBridgeError(
        response,
        new RequestError(-32004, 'Invalid working directory', {
          errorKind,
          path: targetPath,
        }),
        { route: 'POST /session/:id/cd', sessionId: 'session-1' },
      );
      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: 'Invalid working directory',
        code: errorKind,
        path: targetPath,
      });
    },
  );

  // 【補足】同じ containment_violation でも cd 以外のルート（または文脈なし）では特別扱いせず、
  // 予期しない失敗として 500 + 元の JSON-RPC コード（-32004）+ data を返し、daemonLog.error に記録する。
  // cd 専用のマッピングが他ルートへ漏れていないことの確認。
  it.each([
    undefined,
    'POST /session',
    'POST /session/:id/load',
    'POST /session/:id/worktree-reset',
  ])('preserves non-cd containment errors and logging for %s', (route) => {
    const { response, status, json } = responseMock();
    const daemonLog = { error: vi.fn() } as unknown as DaemonLogger;
    const data = {
      errorKind: 'containment_violation',
      path: '/outside/workspace',
    };
    const error = new RequestError(-32004, 'Invalid working directory', data);
    const context = route ? { route, sessionId: 'session-1' } : undefined;

    sendBridgeError(response, error, context, daemonLog);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid working directory',
      code: -32004,
      data,
    });
    expect(daemonLog.error).toHaveBeenCalledWith(
      error.message,
      error,
      context ?? {},
    );
  });
});

// 【補足】セッションの保存領域・成果物（artifact）ライブラリに関するエラー。
describe('artifact library errors', () => {
  // 【補足】foreign_project（別プロジェクトのセッション）は存在を明かさないよう 404 session_not_found、
  // それ以外（曖昧・不明なプロジェクト、通常ファイルでない）は 409 session_storage_conflict。
  it.each([
    'foreign_project',
    'ambiguous_project',
    'unknown_project',
    'non_regular',
  ] as const)('maps %s storage failures explicitly', (reason) => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new SessionStorageEntryError('session-1', reason),
    );
    expect(status).toHaveBeenCalledWith(
      reason === 'foreign_project' ? 404 : 409,
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code:
          reason === 'foreign_project'
            ? 'session_not_found'
            : 'session_storage_conflict',
      }),
    );
  });
  // 【補足】成果物の変更をマネージドセッションの権限外から行おうとした拒否は、再開失敗とは別の固有コードで 409 にする。
  it('keeps artifact mutation refusal distinct from resume failures', () => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new SessionArtifactLibraryError(
        'session-1',
        'artifact_mutation_requires_managed_authority',
        'Artifact mutation must use its managed session authority.',
      ),
    );
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      code: 'artifact_mutation_requires_managed_authority',
      error: 'Artifact mutation must use its managed session authority.',
    });
  });
});

// 【補足】メッセージ削除まわりのエラー。
describe('message deletion errors', () => {
  // 【補足】履歴コンテキストの回復が必要な状態では 503 を返し、persisted（永続化済み）フラグを付けない。
  // 後続のリクエストが永続化済みだと誤認されないようにするため。
  it('does not certify a later request as persisted while context recovery is required', () => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new RequestError(-32000, 'Reload the session', {
        errorKind: 'session_history_context_unavailable',
      }),
    );
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Reload the session',
      code: 'session_history_context_unavailable',
    });
  });

  // 【補足】削除自体はディスクに確定したがコンテキストの再構築ができなかった場合、503 でも
  // persisted: true と削除済みのグループ ID・プロンプト ID を返し、クライアントが表示を同期できるようにする。
  it('preserves committed deletion identities in the 503 response', () => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new RequestError(-32000, 'Reopen the session', {
        errorKind: 'message_deletion_context_unavailable',
        deletedGroupIds: ['group'],
        deletedPromptIds: ['prompt'],
      }),
    );
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Reopen the session',
      code: 'message_deletion_context_unavailable',
      persisted: true,
      deletedGroupIds: ['group'],
      deletedPromptIds: ['prompt'],
    });
  });

  // 【補足】JSON-RPC の -32602（不正パラメータ）でも、保存済み履歴が壊れている場合は 400 ではなく 409 message_history_invalid。
  it('reports invalid stored history separately from invalid selections', () => {
    const { response, status, json } = responseMock();
    sendBridgeError(
      response,
      new RequestError(-32602, 'Invalid history', {
        errorKind: 'message_history_invalid',
      }),
    );
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid history',
      code: 'message_history_invalid',
    });
  });
});

// 【補足】セッションへの添付ファイルアップロードのエラー。
describe('session attachment upload errors', () => {
  // 【補足】保存失敗（500）は cause（EACCES とファイル名を含む）をデーモンログには error で残すが、
  // クライアントへの JSON には汎用メッセージとコードだけを返す（内部情報の漏えい防止）。
  it('records storage failures with their cause without exposing it to clients', () => {
    const { response, status, json } = responseMock();
    const cause = Object.assign(new Error('EACCES: data.csv'), {
      code: 'EACCES',
    });
    const daemonLog = {
      error: vi.fn(),
      warn: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new SessionAttachmentUploadError(
        500,
        'attachment_upload_storage_failed',
        'Could not store attachment',
        cause,
      ),
      { route: 'POST /session/:id/attachment-uploads/:uploadId/complete' },
      daemonLog,
    );

    expect(daemonLog.error).toHaveBeenCalledWith(
      cause.message,
      cause,
      expect.objectContaining({
        route: 'POST /session/:id/attachment-uploads/:uploadId/complete',
      }),
    );
    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      error: 'Could not store attachment',
      code: 'attachment_upload_storage_failed',
    });
  });

  // 【補足】容量超過（429）は想定内のエラーなので error ではなく warn で記録する。
  it('records capacity failures as expected errors', () => {
    const { response, status } = responseMock();
    const daemonLog = {
      error: vi.fn(),
      warn: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new SessionAttachmentUploadError(
        429,
        'attachment_upload_capacity_exceeded',
        'Attachment upload capacity is exhausted',
      ),
      undefined,
      daemonLog,
    );

    expect(daemonLog.warn).toHaveBeenCalledWith(
      'Attachment upload capacity is exhausted',
      expect.objectContaining({ errorType: 'SessionAttachmentUploadError' }),
    );
    expect(daemonLog.error).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(429);
  });

  // 【補足】保存領域がコピー中で使用中（503）の場合は retryable: true を付け、クライアントに再試行を促す。
  it('marks a busy store as retryable', () => {
    const { response, status, json } = responseMock();
    const daemonLog = { error: vi.fn() } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new SessionAttachmentUploadError(
        503,
        'attachment_upload_store_busy',
        'Session attachments are being copied',
      ),
      undefined,
      daemonLog,
    );

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Session attachments are being copied',
      code: 'attachment_upload_store_busy',
      retryable: true,
    });
    expect(daemonLog.error).toHaveBeenCalled();
  });
});

// 【補足】esbuild でバンドルが分かれると同じクラスでも instanceof が効かないことがある。そのため
// name と code（安定した契約）だけを持つ普通の Error でも正しく 400 / 422 にマッピングされることを確認する。
describe('startup errors across bundle boundaries', () => {
  it.each([
    ['invalid_startup_config', 400],
    ['startup_config_rejected', 422],
  ] as const)('maps %s by its stable contract', (code, httpStatus) => {
    const error = Object.assign(new Error('startup rejected'), {
      name: 'SessionStartupConfigError',
      code,
    });
    const { response, status, json } = responseMock();
    sendBridgeError(response, error);
    expect(status).toHaveBeenCalledWith(httpStatus);
    expect(json).toHaveBeenCalledWith({ code, error: 'startup rejected' });
  });
});

// 【補足】ワークフロー実行のパラメータ・状態エラー。
describe('workflow parameter errors', () => {
  // 【補足】RequestError のインスタンス（request）と、toErrorResponse() を JSON 往復させてクラス情報を
  // 失った素のオブジェクト（wire＝通信路を通った後の形）の両方で、400 workflow_invalid_params になること。
  it.each(['request', 'wire'] as const)(
    'preserves parameter details from a %s error',
    (transport) => {
      const source = RequestError.invalidParams(
        { errorKind: 'workflow_invalid_params' },
        '`sourceRef` must contain non-empty id and revision strings',
      );
      const error: unknown =
        transport === 'request'
          ? source
          : JSON.parse(JSON.stringify(source.toErrorResponse()));
      const { response, status, json } = responseMock();

      sendBridgeError(response, error);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: source.message,
        code: 'workflow_invalid_params',
      });
    },
  );

  // 【補足】ジャーナル・引数が無い、別の場所で実行中、といった状態の競合は 409 とメッセージを返す。
  it.each([
    'workflow_journal_unavailable',
    'workflow_args_unavailable',
    'workflow_run_live_elsewhere',
  ])('answers %s with 409 and its message', (errorKind) => {
    const source = RequestError.invalidParams(
      { errorKind },
      'Workflow run wf_1234abcd has no journal on disk',
    );
    const { response, status, json } = responseMock();

    sendBridgeError(response, source);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: source.message,
      code: errorKind,
    });
  });

  // 【補足】実行再開の記録に失敗した場合は一時的な障害として 503。
  it('answers workflow_not_recorded with 503 and its message', () => {
    const source = RequestError.invalidParams(
      { errorKind: 'workflow_not_recorded' },
      'Could not record that workflow run wf_1234abcd is running again',
    );
    const { response, status, json } = responseMock();

    sendBridgeError(response, source);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: source.message,
      code: 'workflow_not_recorded',
    });
  });

  // 【補足】分類されないエラー（素の Error、errorKind の無い invalidParams、未知の errorKind）は 500 にフォールバックする。
  it.each([
    new Error('Unexpected workflow failure'),
    RequestError.invalidParams(undefined, 'Unclassified parameter error'),
    RequestError.internalError(
      { errorKind: 'unknown_workflow_error' },
      'Unexpected workflow failure',
    ),
  ])('keeps unclassified errors as internal failures: %s', (error) => {
    const { response, status, json } = responseMock();
    const daemonLog = { error: vi.fn() } as unknown as DaemonLogger;

    sendBridgeError(response, error, undefined, daemonLog);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ error: error.message }),
    );
  });
});

// 【補足】ACP 子プロセス（エージェント実行プロセス）の同時実行数上限に関するエラー。
describe('child capacity errors', () => {
  // 【補足】容量超過エラーを直接投げても、ワークスペースランタイム初期化エラーに包まれていても、
  // 503 と上限値・使用数を返すこと。Retry-After は付けない（いつ空くか分からないため【推測】）。
  it.each([false, true])(
    'preserves capacity through runtime wrapper=%s',
    (wrapped) => {
      const capacity = new AcpChildCapacityExceededError(6, 6);
      const { response, status, json, set } = responseMock();
      sendBridgeError(
        response,
        wrapped ? new WorkspaceRuntimeInitializationError(capacity) : capacity,
      );
      expect(status).toHaveBeenCalledWith(503);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: capacity.code,
          maxConcurrentChildren: 6,
          committedAcpChildren: 6,
        }),
      );
      expect(set).not.toHaveBeenCalled();
    },
  );
  // 【補足】スタンドアロンセッション作成がロールバック済みで、その原因が容量超過だった場合、
  // capacity 情報と retryable: true を本文に残し、Retry-After は付けない。
  it('retains a verified standalone rollback and its capacity cause without Retry-After', () => {
    const capacity = {
      code: 'acp_child_capacity_exhausted' as const,
      maxConcurrentChildren: 1,
      committedAcpChildren: 1,
    };
    const { response, status, json, set } = responseMock();
    sendBridgeError(
      response,
      new StandaloneSessionServiceError(
        'standalone_creation_rolled_back',
        'session-1',
        'rolled back',
        true,
        capacity,
      ),
    );
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'standalone_creation_rolled_back',
        capacity,
        sessionId: 'session-1',
        retryable: true,
      }),
    );
    expect(set).not.toHaveBeenCalled();
  });
});

// 【補足】セッションの書き込み・ソース・エンジン・ランタイムなど、多様なエラー種別のマッピング。
describe('sendBridgeError session writer errors', () => {
  // 【補足】セッションソース（参照資料）のエラーを、ローカルのクラス（local）と JSON-RPC 越しの data.errorKind（rpc）の
  // 両方で検証する。invalid_source は利用者の誤りなので 400 + warn、永続化不能は障害なので 503 + error ログ。
  it.each(['local', 'rpc'] as const)(
    'records %s source failures with request context',
    (transport) => {
      for (const [code, statusCode, level] of [
        ['invalid_source', 400, 'warn'],
        ['source_persistence_unavailable', 503, 'error'],
      ] as const) {
        const { response, status, json } = responseMock();
        const daemonLog = {
          warn: vi.fn(),
          error: vi.fn(),
        } as unknown as DaemonLogger;
        const error =
          transport === 'local'
            ? new SessionSourceError(code, 'Source operation failed')
            : Object.assign(new Error('Source operation failed'), {
                data: { errorKind: code },
              });
        const context = {
          route: 'POST /session/:id/sources',
          sessionId: 'session-1',
        };

        sendBridgeError(response, error, context, daemonLog);

        expect(status).toHaveBeenCalledWith(statusCode);
        expect(json).toHaveBeenCalledWith({
          error: 'Source operation failed',
          code,
        });
        if (level === 'error') {
          expect(daemonLog.error).toHaveBeenCalledWith(
            error.message,
            error,
            context,
          );
        } else {
          expect(daemonLog.warn).toHaveBeenCalledWith(error.message, {
            ...context,
            errorType: error.name,
          });
        }
      }
    },
  );

  // 【補足】daemonLog が渡されないときは process.stderr へ「ルート session=ID」付きで書き出すこと。
  // stderr.write をスパイして黙らせ、finally で必ず元に戻す。
  it('logs unavailable source persistence to stderr without a daemon logger', () => {
    const { response } = responseMock();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      sendBridgeError(
        response,
        new SessionSourceError(
          'source_persistence_unavailable',
          'Source persistence is unavailable',
        ),
        { route: 'POST /session/:id/sources', sessionId: 'session-1' },
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('POST /session/:id/sources session=session-1'),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】MCP サーバーの認証が既に進行中なら 409。
  it('maps concurrent MCP authentication to conflict', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(response, new McpAuthenticationInProgressError());

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: 'Another MCP authentication is already in progress',
      code: 'mcp_authentication_in_progress',
    });
  });

  // 【補足】セッション終了処理中の SessionNotFoundError は 404 だが、code に session_closing を載せて区別できるようにする。
  it('serializes the structured session-closing code', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new SessionNotFoundError(
        'session-1',
        'The session is closing',
        'session_closing',
      ),
    );

    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({
      error: 'No session with id "session-1". The session is closing',
      code: 'session_closing',
      sessionId: 'session-1',
    });
  });

  // 【補足】デーモンが停止準備（draining）中でセッション保守を受け付けないときは 503 daemon_draining。
  it('maps sealed session maintenance to daemon_draining', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(response, new DaemonDrainingError());

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error:
        'The daemon is draining and no longer accepts session maintenance.',
      code: 'daemon_draining',
      errorKind: 'daemon_draining',
    });
  });

  // 【補足】newSession の初期化タイムアウトは 504 + Retry-After（タイムアウト秒数の 10）+ retryable: true。
  it('maps session initialization timeouts with the public retry contract', () => {
    const { response, status, json, set } = responseMock();
    const error = new BridgeTimeoutError('newSession', 10_000);

    sendBridgeError(response, error);

    expect(set).toHaveBeenCalledWith('Retry-After', '10');
    expect(status).toHaveBeenCalledWith(504);
    expect(json).toHaveBeenCalledWith({
      error: error.message,
      code: 'init_timeout',
      errorKind: 'init_timeout',
      retryable: true,
      timeoutMs: 10_000,
    });
  });

  // 【補足】initialize（ACP チャネル初期化）のタイムアウトは Retry-After も retryable も付けず、phase を示す縮小版の本文にする。
  it('maps channel initialization timeouts without caller context to the reduced contract', () => {
    const { response, status, json, set } = responseMock();
    const error = new BridgeTimeoutError('initialize', 10_000);

    sendBridgeError(response, error);

    expect(set).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(504);
    expect(json).toHaveBeenCalledWith({
      error: error.message,
      code: 'init_timeout',
      errorKind: 'init_timeout',
      phase: 'channel.initialize',
      timeoutMs: 10_000,
    });
  });

  // 【補足】Conversations 機能のランタイム所有権エラーはすべて 503。retryable はエラー側の値をそのまま返す。
  it.each([
    ['conversation_runtime_in_use', true],
    ['conversation_runtime_unavailable', true],
    ['conversation_root_compromised', false],
    ['conversation_runtime_ownership_compromised', false],
  ] as const)(
    'maps Conversations runtime ownership %s to 503',
    (code, retryable) => {
      const { response, status, json } = responseMock();
      const error = new ConversationRuntimeOwnershipError(code, retryable);

      sendBridgeError(response, error);

      expect(status).toHaveBeenCalledWith(503);
      expect(json).toHaveBeenCalledWith({
        error: error.message,
        code,
        retryable,
      });
    },
  );

  // 【補足】スタンドアロンセッションサービスのエラーコードごとの HTTP ステータス表。
  // retryable のときだけ Retry-After が設定される（set の呼び出し回数で確認）。
  it.each([
    ['invalid_request', 400, false],
    ['standalone_session_not_found', 404, false],
    ['session_busy', 409, true],
    ['working_directory_compromised', 409, false],
    ['deletion_recovery_compromised', 409, false],
    ['standalone_session_operation_failed', 500, false],
    ['standalone_creation_rolled_back', 500, true],
    ['standalone_creation_outcome_unknown', 500, false],
    ['transcript_deletion_failed', 500, true],
    ['transcript_deletion_outcome_unknown', 500, false],
    ['working_directory_recovery_failed', 500, true],
  ] as const)(
    'maps standalone service %s to %i',
    (code, expectedStatus, retryable) => {
      const { response, status, json, set } = responseMock();
      const error = new StandaloneSessionServiceError(
        code,
        'session-1',
        'public standalone error',
        retryable,
      );

      sendBridgeError(response, error);

      expect(status).toHaveBeenCalledWith(expectedStatus);
      expect(json).toHaveBeenCalledWith({
        error: 'public standalone error',
        code,
        errorKind: code,
        retryable,
        sessionId: 'session-1',
      });
      expect(set).toHaveBeenCalledTimes(retryable ? 1 : 0);
    },
  );

  // 【補足】500 系のスタンドアロン失敗も、ルートとセッション ID 付きで warn ログに残る。
  it('records 500-class standalone failures with request context', () => {
    const { response } = responseMock();
    const daemonLog = {
      warn: vi.fn(),
    } as unknown as DaemonLogger;
    const error = new StandaloneSessionServiceError(
      'standalone_creation_outcome_unknown',
      'session-1',
      'standalone outcome unknown',
    );

    sendBridgeError(
      response,
      error,
      { route: 'POST /standalone/session', sessionId: 'session-1' },
      daemonLog,
    );

    expect(daemonLog.warn).toHaveBeenCalledWith('standalone outcome unknown', {
      route: 'POST /standalone/session',
      sessionId: 'session-1',
      errorType: 'StandaloneSessionServiceError',
    });
  });

  // 【補足】大文字小文字だけが異なる複数の永続セッションが一致した場合は 409 session_conflict。
  it('maps case-only persisted conflicts without active/archive guidance', () => {
    const { response, status, json } = responseMock();
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';

    sendBridgeError(response, new SessionIdCaseConflictError(sessionId));

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: `Multiple persisted sessions match "${sessionId}" by case.`,
      code: 'session_conflict',
      sessionId,
    });
  });

  // 【補足】書き込み所有権（同じセッションを複数プロセスで開かない仕組み）のエラー。
  // 内部の診断情報（cause のロック詳細など）を出さず、固定の公開メッセージを返す。
  it.each([
    {
      error: new SessionWriterConflictError(),
      status: 409,
      kind: 'session_writer_conflict',
      message: 'This session is already open in another Qwen process.',
    },
    {
      error: new SessionWriterLostError(),
      status: 409,
      kind: 'session_writer_lost',
      message: 'Write ownership for this session was lost.',
    },
    {
      error: new SessionTranscriptChangedError(),
      status: 409,
      kind: 'session_transcript_changed',
      message: 'The session transcript changed outside its active writer.',
    },
    {
      error: new SessionWriterUnavailableError({
        cause: new Error('private lock details'),
      }),
      status: 503,
      kind: 'session_writer_unavailable',
      message: 'Session write ownership could not be verified.',
    },
  ])(
    'maps $kind without exposing diagnostics',
    ({ error, status: expectedStatus, kind, message }) => {
      const { response, status, json } = responseMock();

      sendBridgeError(response, error);

      expect(status).toHaveBeenCalledWith(expectedStatus);
      expect(json).toHaveBeenCalledWith({
        error: message,
        code: kind,
        errorKind: kind,
      });
    },
  );

  // 【補足】直列化されたエラー（data.errorKind のみ）でも、元のメッセージ（private lock details）ではなく固定メッセージを使う。
  it('maps a serialized writer error with the fixed public message', () => {
    const { response, status, json } = responseMock();
    const error = Object.assign(new Error('private lock details'), {
      data: { errorKind: 'session_writer_unavailable' },
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Session write ownership could not be verified.',
      code: 'session_writer_unavailable',
      errorKind: 'session_writer_unavailable',
    });
  });

  // 【補足】セッションが Managed 実行エンジンに属していて現在のエンジンで再開できない場合は 409（JSON-RPC コード -32024）。
  it('maps a Managed engine rejection to HTTP 409', () => {
    const { response, status, json } = responseMock();
    const error = new RequestError(-32024, 'belongs to managed', {
      errorKind: 'session_execution_engine_unavailable',
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error:
        'This session cannot be resumed with the current execution engine.',
      code: 'session_execution_engine_unavailable',
      errorKind: 'session_execution_engine_unavailable',
    });
  });

  // 【補足】ホスト側で検出した所有者の競合（SessionExecutionEngineError）も同じ 409 と公開メッセージにそろえる。
  it('maps a paired host owner rejection to the same HTTP 409', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new SessionExecutionEngineError('session-1', 'conflicting owners'),
    );

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error:
        'This session cannot be resumed with the current execution engine.',
      code: 'session_execution_engine_unavailable',
      errorKind: 'session_execution_engine_unavailable',
    });
  });

  // 【補足】Managed エンジンの隔離（quarantine）は一時的状態なので 503。理由のメッセージはそのまま残す。
  it('maps a Managed engine quarantine to HTTP 503 with the reason kept', () => {
    const { response, status, json } = responseMock();
    const error = new RequestError(
      -32024,
      "The Managed engine is quarantined: a Runtime worker's stop could not be proven (3 groups remain).",
      { errorKind: 'managed_engine_quarantined' },
    );

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error:
        "The Managed engine is quarantined: a Runtime worker's stop could not be proven (3 groups remain).",
      code: 'managed_engine_quarantined',
      errorKind: 'managed_engine_quarantined',
    });
  });

  it('answers the service-level quarantine code 503, not the conflict ladder', () => {
    // StandaloneSessionServiceError('managed_engine_quarantined') is how a
    // liftable refusal reaches a daemon route after the bindAndRelease
    // translation; it must satisfy 503=retry-later the same way the raw
    // child refusal does, never fall to the default 409.
    //
    // 日本語
    // StandaloneSessionServiceError('managed_engine_quarantined') は、解除可能な拒否が bindAndRelease の
    // 変換を経てデーモンのルートに届くときの形である。子プロセスからの生の拒否と同じく
    // 「503＝後で再試行」の契約を満たさねばならず、既定の 409 に落ちてはならない。
    const { response, status, json } = responseMock();
    const error = new StandaloneSessionServiceError(
      'managed_engine_quarantined',
      'session-1',
      'The Managed engine is quarantined while a Runtime worker stop stays unproven; retry once it proves.',
      true,
    );

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error:
        'The Managed engine is quarantined while a Runtime worker stop stays unproven; retry once it proves.',
      code: 'managed_engine_quarantined',
      errorKind: 'managed_engine_quarantined',
      retryable: true,
      sessionId: 'session-1',
    });
  });

  // 【補足】エンジン拒否の 2 経路（ホスト側のクラス・子プロセスからの RequestError）とも、理由を warn ログに残すこと。
  // toHaveBeenNthCalledWith(n, ...) は n 回目の呼び出し引数を検証する。
  it('logs why an execution engine rejection happened', () => {
    const daemonLog = { warn: vi.fn() } as unknown as DaemonLogger;
    const ctx = { route: 'POST /session/:id/load', sessionId: 'session-1' };

    sendBridgeError(
      responseMock().response,
      new SessionExecutionEngineError('session-1', 'incomplete transcript'),
      ctx,
      daemonLog,
    );
    sendBridgeError(
      responseMock().response,
      new RequestError(-32024, 'belongs to managed', {
        errorKind: 'session_execution_engine_unavailable',
      }),
      ctx,
      daemonLog,
    );

    expect(daemonLog.warn).toHaveBeenNthCalledWith(
      1,
      'Session execution engine for session-1: incomplete transcript.',
      {
        route: 'POST /session/:id/load',
        sessionId: 'session-1',
        errorType: 'SessionExecutionEngineError',
      },
    );
    expect(daemonLog.warn).toHaveBeenNthCalledWith(
      2,
      'belongs to managed',
      expect.objectContaining({ sessionId: 'session-1' }),
    );
  });

  // 【補足】クライアントが指定したセッション ID が不正なら 400、既に稼働中の ID なら 409（conflict: 'live'）。
  it('maps a Bridge rejection of an invalid requested ID to HTTP 400', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new RequestedSessionIdRejectedError('invalid_session_id'),
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid params: Requested session ID is invalid',
      code: 'invalid_session_id',
    });
  });

  it('maps a Bridge rejection of a live requested ID to HTTP 409', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new RequestedSessionIdRejectedError('session_id_conflict', 'session-1'),
    );

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid params: Session session-1 is already live',
      code: 'session_id_conflict',
      sessionId: 'session-1',
      conflict: 'live',
    });
  });

  // 【補足】Managed エンジンのセッションは分岐（branch）をサポートしないため 409。
  it('maps an unsupported Managed branch to HTTP 409', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(
      response,
      new ManagedSessionBranchUnsupportedError('session-1'),
    );

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error:
        'Session session-1 runs on the Managed execution engine, which does not support branching',
      code: 'managed_session_branch_unsupported',
      sessionId: 'session-1',
    });
  });

  // 【補足】トランスクリプトのターン位置（anchor）が不正なら 400 invalid_turn_anchor。クラス版と直列化版の両方を確認する。
  it('maps an invalid transcript turn anchor to the public 400 contract', () => {
    const { response, status, json } = responseMock();

    sendBridgeError(response, new InvalidSessionTranscriptTurnAnchorError(), {
      sessionId: 'session-1',
    });

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid transcript turn anchor',
      code: 'invalid_turn_anchor',
      sessionId: 'session-1',
    });
  });

  it('maps a serialized invalid turn anchor to the public 400 contract', () => {
    const { response, status, json } = responseMock();
    const error = Object.assign(new Error('Invalid transcript turn anchor'), {
      data: { errorKind: 'invalid_turn_anchor' },
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid transcript turn anchor',
      code: 'invalid_turn_anchor',
    });
  });

  // 【補足】セッションが提供しない操作（例: Managed セッションでの cd）は利用者側の誤りとして 400、error ログには出さない。
  it('maps an operation the session does not offer to 400', () => {
    const { response, status, json } = responseMock();
    const daemonLog = { error: vi.fn() } as unknown as DaemonLogger;
    const error = Object.assign(
      new Error(
        'Invalid params: A Managed session cannot change its directory.',
      ),
      { data: { errorKind: 'unsupported_operation' } },
    );

    sendBridgeError(
      response,
      error,
      { route: 'POST /session/:id/cd' },
      daemonLog,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'Invalid params: A Managed session cannot change its directory.',
      code: 'unsupported_operation',
    });
    // Not reported as an unexpected bridge failure.
    // 予期しないブリッジ障害としては報告しない。
    expect(daemonLog.error).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペースランタイムが起動中なら 503 + Retry-After: 5。
  it('maps runtime still starting to 503 with Retry-After', () => {
    const { response, set, status, json } = responseMock();
    const daemonLog = {
      error: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new WorkspaceRuntimeStillStartingError(),
      { route: 'POST /workspace/runtime/ensure' },
      daemonLog,
    );

    expect(set).toHaveBeenCalledWith('Retry-After', '5');
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Workspace runtime is still starting',
      code: 'runtime_still_starting',
    });
    expect(daemonLog.error).toHaveBeenCalledWith(
      'Workspace runtime is still starting',
      expect.any(WorkspaceRuntimeStillStartingError),
      { route: 'POST /workspace/runtime/ensure' },
    );
  });

  // 【補足】ランタイム初期化失敗は、ラッパーではなく根本原因（cause）をログに記録し、クライアントには汎用メッセージ + 503。
  it('logs the cause of runtime initialization failures', () => {
    const { response, set, status, json } = responseMock();
    const cause = new Error('child initialize failed');
    const daemonLog = {
      error: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new WorkspaceRuntimeInitializationError(cause),
      { route: 'POST /workspace/runtime/ensure' },
      daemonLog,
    );

    expect(daemonLog.error).toHaveBeenCalledWith(
      'child initialize failed',
      cause,
      { route: 'POST /workspace/runtime/ensure' },
    );
    expect(set).toHaveBeenCalledWith('Retry-After', '5');
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Workspace runtime failed to initialize',
      code: 'runtime_initialization_failed',
    });
  });

  // 【補足】ワークスペース削除中（draining）の応答に隠れた実際の失敗原因（preheat failed）もログに残ること。
  it('logs the cause of a runtime failure hidden by workspace draining', () => {
    const { response, set, status, json } = responseMock();
    const cause = new Error('preheat failed');
    const daemonLog = {
      error: vi.fn(),
    } as unknown as DaemonLogger;

    sendBridgeError(
      response,
      new WorkspaceDrainingError('/workspace', cause),
      { route: 'POST /workspace/runtime/ensure' },
      daemonLog,
    );

    expect(daemonLog.error).toHaveBeenCalledWith('preheat failed', cause, {
      route: 'POST /workspace/runtime/ensure',
    });
    expect(set).toHaveBeenCalledWith('Retry-After', '5');
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: 'Workspace "/workspace" is being removed',
      code: 'workspace_draining',
      workspaceCwd: '/workspace',
    });
  });

  // 【補足】信頼されていないワークスペース（フォルダの信頼設定）は data.httpStatus に従い 403。
  it('maps an untrusted workspace bridge error to 403', () => {
    const { response, status, json } = responseMock();
    const error = Object.assign(new Error('Workspace is not trusted'), {
      data: { errorKind: 'untrusted_workspace', httpStatus: 403 },
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      error: 'Workspace is not trusted',
      code: 'untrusted_workspace',
    });
  });

  // 【補足】子プロセス由来のエラーメッセージ（ここでは '/private/path leaked'）や data.path を本文に出さず、
  // errorKind ごとの固定メッセージで 409 を返すこと（パス情報の漏えい防止）。
  it.each([
    {
      kind: 'session_busy',
      message: 'The session is busy.',
      retryable: true,
    },
    {
      kind: 'working_directory_missing',
      message: 'The standalone working directory is missing.',
      retryable: true,
    },
    {
      kind: 'working_directory_compromised',
      message: 'The standalone working directory identity is compromised.',
      retryable: false,
    },
  ] as const)(
    'maps $kind without exposing child error details',
    ({ kind, message, retryable }) => {
      const { response, status, json, set } = responseMock();
      const error = Object.assign(new Error('/private/path leaked'), {
        data: { errorKind: kind, path: '/private/path' },
      });

      sendBridgeError(response, error, { sessionId: 'session-1' });

      expect(status).toHaveBeenCalledWith(409);
      expect(json).toHaveBeenCalledWith({
        error: message,
        code: kind,
        errorKind: kind,
        retryable,
        sessionId: 'session-1',
      });
      expect(set).toHaveBeenCalledTimes(retryable ? 1 : 0);
    },
  );

  // 【補足】Goal（目標管理）機能のエラー。競合・不正な状態遷移は 409、永続化失敗は 500。
  it.each([
    ['goal_conflict', 409],
    ['goal_invalid_transition', 409],
    ['goal_persist_failed', 500],
  ] as const)('maps %s to %i', (kind, expectedStatus) => {
    // A persistence failure is not retryable; surfacing it as a 409 sends the
    // client back to re-sync `current` and retry a write that cannot succeed,
    // and the inverse turns an ordinary conflict into a 500.
    //
    // 日本語
    // 永続化の失敗は再試行しても成功しない。これを 409 で返すとクライアントは `current` を再同期して
    // 成功しえない書き込みを再試行してしまうし、逆（競合を 500 にする）だと普通の競合が 500 になってしまう。
    const { response, status, json } = responseMock();
    const error = Object.assign(new Error('goal control failed'), {
      data: { errorKind: kind },
    });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(expectedStatus);
    expect(json).toHaveBeenCalledWith({
      error: 'goal control failed',
      code: kind,
    });
  });

  it('forwards the current Goal snapshot on a conflict', () => {
    // The client re-syncs from `current` before retrying; dropping it leaves it
    // retrying against the revision the daemon just rejected.
    //
    // 日本語
    // クライアントは再試行前に `current`（最新の Goal スナップショット）から再同期する。これを落とすと、
    // デーモンがたった今拒否したリビジョンに対して再試行し続けることになる。
    const { response, json } = responseMock();
    const current = { v: 2, activity: 'idle', goal: null };
    const error = Object.assign(new Error('goal revision changed'), {
      data: { errorKind: 'goal_conflict', current },
    });

    sendBridgeError(response, error);

    expect(json).toHaveBeenCalledWith({
      error: 'goal revision changed',
      code: 'goal_conflict',
      current,
    });
  });

  // 【補足】添付ファイル参照が不正なら 400、既に消えている（gone）なら 410。
  it.each([
    ['invalid_session_attachment_reference', 400],
    ['session_attachment_gone', 410],
  ] as const)('maps %s to %i', (code, expectedStatus) => {
    const { response, status, json } = responseMock();
    const error = Object.assign(new Error('media reference failed'), { code });

    sendBridgeError(response, error);

    expect(status).toHaveBeenCalledWith(expectedStatus);
    expect(json).toHaveBeenCalledWith({
      error: 'media reference failed',
      code,
    });
  });
});

// 【補足】OpenTelemetry のスパンへの例外記録（recordException）が、元のスタックトレースと code を保ちつつ
// 秘密情報を漏らさないことを検証する。
describe('standalone telemetry fidelity', () => {
  // 【補足】trace.getSpan をスパイして偽スパンを返し、recordException に渡された例外を調べる。
  //   - creation=false（削除失敗）: 元の例外オブジェクトをそのまま記録する
  //   - creation=true（作成ロールバック）: creationDiagnostic を持つため、stack・name・code だけを写した
  //     別オブジェクトを記録し、cause や privatePayload（SECRET_*）は含めない。元の例外の cause は変更しない。
  it.each([false, true])(
    'preserves stack and exception code for creation=%s',
    (creation) => {
      const original = new StandaloneSessionServiceError(
        creation
          ? 'standalone_creation_rolled_back'
          : 'transcript_deletion_failed',
        '11111111-1111-4111-8111-111111111111',
        'Safe public failure',
        true,
        undefined,
        { cause: new Error('SECRET_CAUSE') },
      );
      original.stack = `${original.name}: ${original.message}\n    at originalThrowSite (service.ts:42:1)`;
      if (creation)
        original.creationDiagnostic = {
          sessionId: original.sessionId!,
          phase: 'spawn_pre_dispatch',
          reason: 'unknown',
          dispatchState: 'not_dispatched',
          cleanupOutcome: 'rolled_back',
        };
      Object.assign(original, { privatePayload: 'SECRET_PAYLOAD' });
      const recordException = vi.fn();
      const span = {
        recordException,
        setAttributes: vi.fn(),
        setStatus: vi.fn(),
      } as unknown as Span;
      const getSpan = vi.spyOn(trace, 'getSpan').mockReturnValue(span);
      try {
        const { response, status } = responseMock();
        sendBridgeError(response, original);
        expect(status).toHaveBeenCalledWith(500);
        expect(recordException).toHaveBeenCalledOnce();
        const recorded = recordException.mock.calls[0][0] as Error & {
          code: string;
        };
        expect(recorded.stack).toBe(original.stack);
        expect(recorded.name).toBe(original.name);
        expect(recorded.code).toBe(original.code);
        if (creation) {
          expect(recorded).not.toBe(original);
          expect(recorded.cause).toBeUndefined();
          expect(JSON.stringify(recorded)).not.toContain('SECRET_');
          expect(original.cause).toBeInstanceOf(Error);
        } else expect(recorded).toBe(original);
      } finally {
        getSpan.mockRestore();
      }
    },
  );

  // 【補足】負荷制御による受付拒否（SystemOverloadedError）は 503 + Retry-After: 15。応答本文には
  // workspaceCwd を含めないが、ログにはエラーに後付けされた（stamped）sessionId・operation・workspaceCwd を残す。
  it('logs the stamped sessionId fallback for SystemOverloadedError without leaking workspaceCwd', () => {
    const { response, set, status, json } = responseMock();
    const warn = vi.fn();
    const daemonLog = { warn } as unknown as DaemonLogger;
    const err = Object.assign(new SystemOverloadedError('cpu_load', 3, 5), {
      operation: 'spawn',
      workspaceCwd: '/work/a',
      sessionId: 'sess-caller-supplied',
    });

    sendBridgeError(response, err, { route: 'POST /session' }, daemonLog);

    expect(set).toHaveBeenCalledWith('Retry-After', '15');
    expect(status).toHaveBeenCalledWith(503);
    const body = json.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body).toMatchObject({
      code: 'system_overloaded',
      reason: 'cpu_load',
      loadRatio: 3,
      eventLoopLagP99Ms: 5,
    });
    expect(body).not.toHaveProperty('workspaceCwd');
    expect(warn).toHaveBeenCalledWith(
      'load admission rejected',
      expect.objectContaining({
        route: 'POST /session',
        sessionId: 'sess-caller-supplied',
        operation: 'spawn',
        workspaceCwd: '/work/a',
        reason: 'cpu_load',
      }),
    );
  });
});
