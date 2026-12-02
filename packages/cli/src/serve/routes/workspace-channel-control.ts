/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネルワーカー（外部チャットサービス連携を動かす子プロセス）の
// 実行時制御 API を登録する。
//   GET    /workspace/channel         現在の制御状態（有効か・選択中チャネル・ワーカー状況）
//   PUT    /workspace/channel         起動するチャネルの選択を設定（ワーカー起動/再構成）
//   DELETE /workspace/channel         ワーカーを停止
//   POST   /workspace/channel/reload  ワーカーを再読み込み（設定変更の反映）
// 呼び出し元は packages/cli/src/serve/server.ts の `registerWorkspaceChannelControlRoutes(app, {...})`。
// 実際の起動・停止処理は依存として注入される関数（../channel-worker-manager.ts 側）が行い、
// このファイルは入力検証・ドレイン中の拒否・エラーの HTTP ステータス変換・診断文字列の無害化を担う。

import type { Application, Request, RequestHandler, Response } from 'express';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { MAX_WORKSPACE_PATH_LENGTH } from '@qwen-code/acp-bridge/workspacePaths';
import { sanitizeLogText } from '@qwen-code/channel-base';
import { normalizeServeChannelSelection } from '../channel-selection.js';
import {
  MAX_CHANNEL_STARTUP_FAILURES,
  MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
} from '../channel-worker-startup-ipc.js';
import { normalizeWorkerDiagnostic } from '../channel-worker-diagnostics.js';
import type {
  ChannelWorkerControlState,
  ChannelWorkerSetResult,
  ChannelWorkerStopResult,
} from '../channel-worker-manager.js';
import type { ChannelWorkerSnapshot } from '../channel-worker-supervisor.js';
import type { SendBridgeError } from '../server/error-response.js';
import type { ServeChannelSelection } from '../types.js';

// 【補足】server.ts から注入される依存。任意（`?:`）の操作関数は、提供されたものに対応する
// ルートだけが登録される（例: stopChannelWorker が無ければ DELETE は存在しない）。
// - isDaemonDraining: デーモンが終了処理中（ドレイン中）か。中なら書き込み系は 503
// - isManagerInitializing: ワーカーマネージャーが初期化中か（reload の事前チェックで使用）
// - parseAndValidateClientId: `X-Qwen-Client-Id` を検証。不正時は 400 を書いて null を返す
interface RegisterWorkspaceChannelControlRoutesDeps {
  getChannelWorkerControl: () => ChannelWorkerControlState;
  isDaemonDraining?: () => boolean;
  isManagerInitializing?: () => boolean;
  setChannelWorkerSelection?: (
    selection: ServeChannelSelection,
  ) => Promise<ChannelWorkerSetResult>;
  stopChannelWorker?: () => Promise<ChannelWorkerStopResult>;
  reloadChannelWorker?: () => Promise<ChannelWorkerSnapshot>;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
}

// 【補足】PUT ボディの `selection` を検証して ServeChannelSelection に変換する。
// 受け付ける形は `{ mode: 'all' }` または `{ mode: 'names', names: string[] }` のみ。
// names は normalizeServeChannelSelection（../channel-selection.ts）で正規化（重複除去・'all' 混在の拒否等）し、
// 結果が 'names' モードでなければ（空など）エラーにする。失敗時は 400 を書いて undefined を返す。
function parseSelection(
  body: Record<string, unknown>,
  res: Response,
): ServeChannelSelection | undefined {
  const raw = body['selection'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    res.status(400).json({
      error: '`selection` must be an object.',
      code: 'invalid_channel_selection',
    });
    return undefined;
  }
  const selection = raw as Record<string, unknown>;
  if (selection['mode'] === 'all') {
    if (selection['names'] !== undefined) {
      res.status(400).json({
        error: '`names` cannot be used with selection mode `all`.',
        code: 'invalid_channel_selection',
      });
      return undefined;
    }
    return { mode: 'all' };
  }
  if (selection['mode'] !== 'names' || !Array.isArray(selection['names'])) {
    res.status(400).json({
      error: 'Selection must use mode `all` or a `names` array.',
      code: 'invalid_channel_selection',
    });
    return undefined;
  }
  if (!selection['names'].every((name) => typeof name === 'string')) {
    res.status(400).json({
      error: 'Every channel name must be a string.',
      code: 'invalid_channel_selection',
    });
    return undefined;
  }
  try {
    const normalized = normalizeServeChannelSelection(
      selection['names'] as string[],
    );
    if (!normalized || normalized.mode !== 'names') {
      throw new Error('At least one named channel is required.');
    }
    return normalized;
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : String(error),
      code: 'invalid_channel_selection',
    });
    return undefined;
  }
}

// 【補足】ワーカー由来の診断文字列を HTTP 応答に載せる前に無害化する。
//   1. normalizeWorkerDiagnostic で ANSI エスケープ・不可視文字・制御文字を除去
//   2. redactLogCredentials でトークン等の資格情報を伏せ字にする（秘密情報の漏えい防止）
//   3. sanitizeLogText で maxLength（コードポイント単位）に切り詰め、改行を `\n` 表記に、
//      残りの制御文字を空白に置き換える
function sanitizeControlDiagnostic(value: string, maxLength: number): string {
  return sanitizeLogText(
    redactLogCredentials(normalizeWorkerDiagnostic(value)),
    maxLength,
  );
}

// 【補足】起動失敗エラー（channel_worker_start_failed）に付いている `startupFailures`
// （チャネルごとの接続失敗の詳細）を、信頼できない値として慎重に取り出して応答用に整形する。
// - Reflect.get や slice を try/catch で包むのは、getter が例外を投げる等の異常なオブジェクトでも
//   エラー応答そのものが壊れないようにするための防御。
// - 件数は MAX_CHANNEL_STARTUP_FAILURES までに制限し、超過または元々切り詰め済みなら
//   `startupFailuresTruncated: true` を付ける。
// - 形式が不正な要素は flatMap で空配列を返して捨てる（flatMap は map＋平坦化。[] を返すと除外になる）。
function startupFailureResponseFields(error: unknown): {
  startupFailures?: Array<{
    workspaceCwd: string;
    channel: string;
    phase: 'connect';
    code?: string;
    message: string;
  }>;
  startupFailuresTruncated?: boolean;
} {
  if (!error || typeof error !== 'object') return {};
  let rawFailures: unknown;
  let rawTruncated: unknown;
  try {
    rawFailures = Reflect.get(error, 'startupFailures');
    rawTruncated = Reflect.get(error, 'startupFailuresTruncated');
  } catch {
    return {};
  }
  if (!Array.isArray(rawFailures)) return {};
  let limitedFailures: unknown[];
  let rawFailureCount: number;
  try {
    limitedFailures = rawFailures.slice(0, MAX_CHANNEL_STARTUP_FAILURES);
    rawFailureCount = rawFailures.length;
  } catch {
    return {};
  }
  const startupFailures = limitedFailures.flatMap((raw) => {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
      const failure = raw as Record<string, unknown>;
      if (
        typeof failure['workspaceCwd'] !== 'string' ||
        failure['workspaceCwd'].length === 0 ||
        typeof failure['channel'] !== 'string' ||
        failure['channel'].length === 0 ||
        failure['phase'] !== 'connect' ||
        typeof failure['message'] !== 'string' ||
        failure['message'].length === 0 ||
        (failure['code'] !== undefined &&
          (typeof failure['code'] !== 'string' || failure['code'].length === 0))
      ) {
        return [];
      }
      const workspaceCwd = sanitizeControlDiagnostic(
        failure['workspaceCwd'],
        MAX_WORKSPACE_PATH_LENGTH,
      );
      const channel = sanitizeControlDiagnostic(
        failure['channel'],
        MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
      );
      const message = sanitizeControlDiagnostic(
        failure['message'],
        MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
      );
      const code =
        typeof failure['code'] === 'string'
          ? sanitizeControlDiagnostic(
              failure['code'],
              MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH,
            )
          : undefined;
      if (!workspaceCwd || !channel || !message) return [];
      return [
        {
          workspaceCwd,
          channel,
          phase: 'connect' as const,
          ...(code ? { code } : {}),
          message,
        },
      ];
    } catch {
      return [];
    }
  });
  if (startupFailures.length === 0) return {};
  const truncated =
    rawTruncated === true || rawFailureCount > MAX_CHANNEL_STARTUP_FAILURES;
  return {
    startupFailures,
    ...(truncated ? { startupFailuresTruncated: true } : {}),
  };
}

// 【補足】チャネル制御で発生した既知エラー（`code` プロパティで判別）を HTTP 応答に変換する。
// 処理した場合は true、未知のエラーなら false を返し、呼び出し側が sendBridgeError に回す。
// 対応表:
//   channel_workspace_mismatch / ambiguous_channel_workspace → 400
//   untrusted_workspace → 403（信頼されていないワークスペース）
//   channel_control_workspace_limit_reached → 409（制御できるワークスペース数の上限）
//   channel_service_conflict → 409（別プロセスがチャネルサービスを保持。owner / pid を添える）
//   daemon_draining → 503
//   channel_worker_not_enabled → 409、channel_worker_stop_failed → 500、
//   channel_worker_start_failed → 502（ロールバック結果と起動失敗の詳細を添える）
// 多くの応答に現在の制御状態 `state` を含め、クライアントが再取得せずに画面を更新できるようにしている。
function sendChannelControlError(
  res: Response,
  error: unknown,
  getState: () => ChannelWorkerControlState,
): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message =
    code === 'channel_worker_start_failed'
      ? sanitizeControlDiagnostic(
          rawMessage,
          MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
        )
      : redactLogCredentials(rawMessage);
  if (
    code === 'channel_workspace_mismatch' ||
    code === 'ambiguous_channel_workspace'
  ) {
    res.status(400).json({ error: message, code });
    return true;
  }
  if (code === 'untrusted_workspace') {
    res.status(403).json({ error: message, code });
    return true;
  }
  if (code === 'channel_control_workspace_limit_reached') {
    res.status(409).json({ error: message, code });
    return true;
  }
  if (code === 'channel_service_conflict') {
    const conflict = error as { owner?: unknown; pid?: unknown };
    res.status(409).json({
      error: message,
      code,
      ...(typeof conflict.owner === 'string' ? { owner: conflict.owner } : {}),
      ...(typeof conflict.pid === 'number' ? { pid: conflict.pid } : {}),
    });
    return true;
  }
  if (code === 'daemon_draining') {
    res.status(503).json({
      error: message,
      code,
      state: getState(),
    });
    return true;
  }
  if (
    code !== 'channel_worker_not_enabled' &&
    code !== 'channel_worker_stop_failed' &&
    code !== 'channel_worker_start_failed'
  ) {
    return false;
  }
  const controlError = error as {
    rolledBack?: unknown;
    rollbackError?: unknown;
  };
  const status =
    code === 'channel_worker_not_enabled'
      ? 409
      : code === 'channel_worker_stop_failed'
        ? 500
        : 502;
  res.status(status).json({
    error: message,
    code,
    ...(typeof controlError.rolledBack === 'boolean'
      ? { rolledBack: controlError.rolledBack }
      : {}),
    ...(typeof controlError.rollbackError === 'string' &&
    controlError.rollbackError
      ? {
          rollbackError: sanitizeControlDiagnostic(
            controlError.rollbackError,
            512,
          ),
        }
      : {}),
    ...(code === 'channel_worker_start_failed'
      ? startupFailureResponseFields(error)
      : {}),
    state: getState(),
  });
  return true;
}

// 【補足】チャネル制御ルートの登録関数。server.ts で、制御状態の取得関数と
// （reload）または（set と stop の組）が提供された場合にのみ呼ばれる。
export function registerWorkspaceChannelControlRoutes(
  app: Application,
  deps: RegisterWorkspaceChannelControlRoutesDeps,
): void {
  // 【補足】クライアント ID ヘッダーが不正なら（null）false。応答は既に書き込まれている。
  const parseClient = (req: Request, res: Response): boolean =>
    deps.parseAndValidateClientId(req, res) !== null;

  // 【補足】GET /workspace/channel: 制御状態を返すだけの読み取り専用ルート（ゲートなし）。
  app.get('/workspace/channel', (_req, res) => {
    res.status(200).json(deps.getChannelWorkerControl());
  });

  // 【補足】PUT /workspace/channel: チャネル選択を設定する。チャネルが無効から有効になった
  // （created: true）場合は 201、それ以外（有効状態での選択変更など）は 200。`created` は内部用のフラグなので、分割代入で取り除いてから返す。
  // `deps.setChannelWorkerSelection!` の `!` は非 null アサーション（外側の if で存在確認済みだが、
  // コールバック内では型の絞り込みが効かないためコンパイラーに明示している）。
  if (deps.setChannelWorkerSelection)
    app.put(
      '/workspace/channel',
      deps.mutate({ strict: true }),
      async (req, res) => {
        if (!parseClient(req, res)) return;
        if (deps.isDaemonDraining?.()) {
          res.status(503).json({
            error: 'Daemon is shutting down.',
            code: 'daemon_draining',
            state: deps.getChannelWorkerControl(),
          });
          return;
        }
        const selection = parseSelection(deps.safeBody(req), res);
        if (!selection) return;
        try {
          const result = await deps.setChannelWorkerSelection!(selection);
          const { created, ...response } = result;
          res.status(created === true ? 201 : 200).json(response);
        } catch (error) {
          if (
            sendChannelControlError(res, error, deps.getChannelWorkerControl)
          ) {
            return;
          }
          deps.sendBridgeError(res, error, { route: 'PUT /workspace/channel' });
        }
      },
    );

  // 【補足】DELETE /workspace/channel: チャネルワーカーを停止し、停止結果を返す。
  if (deps.stopChannelWorker)
    app.delete(
      '/workspace/channel',
      deps.mutate({ strict: true }),
      async (req, res) => {
        if (!parseClient(req, res)) return;
        if (deps.isDaemonDraining?.()) {
          res.status(503).json({
            error: 'Daemon is shutting down.',
            code: 'daemon_draining',
            state: deps.getChannelWorkerControl(),
          });
          return;
        }
        try {
          res.status(200).json(await deps.stopChannelWorker!());
        } catch (error) {
          if (
            sendChannelControlError(res, error, deps.getChannelWorkerControl)
          ) {
            return;
          }
          deps.sendBridgeError(res, error, {
            route: 'DELETE /workspace/channel',
          });
        }
      },
    );

  // 【補足】POST /workspace/channel/reload: ワーカーを再読み込みする。マネージャーが初期化中でなく、
  // かつ制御状態が無効（ワーカー未設定）なら、再読み込みする対象が無いので 409 を返す。
  // 初期化中は enabled がまだ確定していないため、この事前チェックを飛ばして本処理に任せる。
  if (deps.reloadChannelWorker) {
    app.post(
      '/workspace/channel/reload',
      deps.mutate({ strict: true }),
      async (req, res) => {
        if (!parseClient(req, res)) return;
        if (deps.isDaemonDraining?.()) {
          res.status(503).json({
            error: 'Daemon is shutting down.',
            code: 'daemon_draining',
            state: deps.getChannelWorkerControl(),
          });
          return;
        }
        if (
          !deps.isManagerInitializing?.() &&
          !deps.getChannelWorkerControl().enabled
        ) {
          res.status(409).json({
            error:
              'This daemon has no channel worker to reload. Set a runtime selection first.',
            code: 'channel_worker_not_enabled',
          });
          return;
        }
        try {
          const worker = await deps.reloadChannelWorker!();
          res.status(200).json({ reloaded: true, worker });
        } catch (error) {
          if (
            sendChannelControlError(res, error, deps.getChannelWorkerControl)
          ) {
            return;
          }
          deps.sendBridgeError(res, error, {
            route: 'POST /workspace/channel/reload',
          });
        }
      },
    );
  }
}
