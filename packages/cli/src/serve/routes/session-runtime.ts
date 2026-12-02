/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import type { DaemonLogger } from '../daemon-logger.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  sendUntrustedWorkspaceResponse,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';

// 【補足】このファイルの役割: デーモン（qwen serve）の HTTP ルートで、リクエストの
// セッション ID から「そのセッションを実際に保持しているワークスペースランタイム
// （WorkspaceRuntime）」を解決する共通ヘルパーを提供する。
// 解決できない場合は適切な HTTP エラー（503/403/404/500 相当）をこの中で送信し、
// 呼び出し側には undefined を返す（呼び出し側は undefined なら即 return するだけでよい）。
// 主な呼び出し元: routes/session.ts、routes/sse-events.ts、routes/permission.ts。
// 関連: ../workspace-registry.ts の resolveLiveSessionOwner()、
// ../workspace-route-runtime.ts のエラーレスポンス送信関数。

// 【補足】プライマリ（デーモン起動時のワークスペース）のランタイムを要求する。
// エントリが active かつランタイムが存在すれば、テレメトリに作業ディレクトリを
// 紐づけてから返す。起動中・ドレイン中などで使えない場合は「ランタイム利用不可」
// レスポンスを送って undefined を返す。
// `entry.current?.runtime` はオプショナルチェーン（Java の null チェック連鎖を
// 1 式で書いたもの。current が null/undefined なら式全体が undefined になる）。
export function requirePrimarySessionRuntime(
  workspaceRegistry: WorkspaceRegistry,
  res: Response,
): WorkspaceRuntime | undefined {
  const entry = workspaceRegistry.primaryEntry;
  const runtime = entry.state === 'active' ? entry.current?.runtime : undefined;
  if (runtime) {
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    return runtime;
  }
  sendWorkspaceRuntimeUnavailable(res, entry);
  return undefined;
}

// 【補足】セッション ID を「生存中のセッション所有者（live-session-owner）」スコープで
// ランタイムに解決する。手順:
//  1. ワークスペースが 1 つだけ（プライマリのみ）なら所有者解決は不要なので
//     プライマリを返す（シングルワークスペース時の高速パス）。
//  2. resolveLiveSessionOwner() の結果（判別共用体 = discriminated union。
//     `kind` フィールドの値で型が絞り込まれる。Java の sealed interface + switch に近い）で分岐:
//     - unavailable: 所有ワークスペースが起動中/ドレイン中など → 503 相当を返す。
//     - found: 見つかったが、プライマリでなく信頼（trust）もされていない
//       ワークスペースなら拒否する（信頼境界を越えた操作を防ぐセキュリティ上の判定）。
//     - not_found: プライマリ自体が未起動ならプライマリの「利用不可」応答を優先し、
//       そうでなければ 404 session_not_found。
//     - ambiguous: 複数ワークスペースが同じセッション ID を持つ異常状態 → 500。
//  `details` は呼び出し側がログに追加したい情報（例: ルート固有のパラメータ）。
//  `details = {}` は分割代入（destructuring）のデフォルト値指定。
export function requireSessionRuntime(opts: {
  sessionId: string;
  route: string;
  res: Response;
  workspaceRegistry: WorkspaceRegistry;
  daemonLog?: DaemonLogger;
  details?: Record<string, unknown>;
}): WorkspaceRuntime | undefined {
  const {
    sessionId,
    route,
    res,
    workspaceRegistry,
    daemonLog,
    details = {},
  } = opts;
  if (workspaceRegistry.listAllEntries().length === 1) {
    return requirePrimarySessionRuntime(workspaceRegistry, res);
  }

  const resolution = workspaceRegistry.resolveLiveSessionOwner(sessionId);
  if (resolution.kind === 'unavailable') {
    daemonLog?.warn('session routing failed', {
      route,
      resolutionKind: 'workspace_runtime_unavailable',
      sessionId,
      ...details,
    });
    sendWorkspaceRuntimeUnavailable(res);
    return undefined;
  }
  if (resolution.kind === 'found') {
    const runtime = resolution.runtime;
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    if (!runtime.primary && !runtime.trusted) {
      daemonLog?.warn('session routing failed', {
        route,
        resolutionKind: 'untrusted_workspace',
        sessionId,
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        ...details,
      });
      sendUntrustedWorkspaceResponse(res, {
        sessionId,
        workspaceCwd: runtime.workspaceCwd,
        workspaceId: runtime.workspaceId,
      });
      return undefined;
    }
    return runtime;
  }

  if (resolution.kind === 'not_found') {
    if (
      workspaceRegistry.primaryEntry.state !== 'active' ||
      !workspaceRegistry.primaryEntry.current
    ) {
      return requirePrimarySessionRuntime(workspaceRegistry, res);
    }
    daemonLog?.warn('session routing failed', {
      route,
      resolutionKind: 'not_found',
      sessionId,
      ...details,
    });
    res.status(404).json({
      error: `No session with id "${sessionId}"`,
      code: 'session_not_found',
      sessionId,
    });
    return undefined;
  }

  // 【補足】ここに来るのは kind === 'ambiguous' のみ（他の kind はすべて上で return 済み
  // なので、TypeScript の制御フロー解析で resolution.runtimes にアクセスできる）。
  // 内部用ランタイム（live-conversation 由来）が 1 つでも含まれる場合は、
  // 内部 ID をクライアントに漏らさないため workspaceIds をレスポンスに含めない。
  const workspaceIds = resolution.runtimes.map(
    (runtime) => runtime.workspaceId,
  );
  daemonLog?.warn('session routing failed', {
    route,
    resolutionKind: 'ambiguous',
    sessionId,
    workspaceIds,
    ...details,
  });
  res.status(500).json({
    error: `Session owner is ambiguous for "${sessionId}"`,
    code: 'ambiguous_session_owner',
    sessionId,
    route,
    ...(resolution.runtimes.every(
      (runtime) => !isInternalWorkspaceRuntime(runtime),
    )
      ? { workspaceIds }
      : {}),
  });
  return undefined;
}
