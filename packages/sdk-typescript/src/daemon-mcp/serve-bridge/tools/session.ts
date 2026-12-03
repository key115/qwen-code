/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション管理系の MCP ツール（session_create / session_load /
// session_resume / session_close / session_update_metadata / session_list / session_set_model /
// session_context）を定義する。tools/index.ts の allTools() から呼ばれる。
// 作成・読込・再開したセッションは state.defaultSessionId（既定セッション）になり、
// 同時に sse.ts の startEventStream() で常時 SSE 購読を始める（prompt ツールの応答収集に必要）。
import { z } from 'zod';
import { tool } from '../../tool.js';
import { formatJsonResult } from '../../formatters.js';
import type { BridgeState } from '../types.js';
import { startEventStream, stopEventStream } from '../sse.js';
import { handler, resolveSessionId } from '../helpers.js';

// 【補足】tool() の戻り値はスキーマ型がツールごとに違うため any[] で返す（下の eslint 特殊コメントで警告を抑止）。
/* eslint-disable @typescript-eslint/no-explicit-any */
export function sessionTools(state: BridgeState): any[] {
  return [
    tool(
      'session_create',
      'Create a new qwen-code session or attach to an existing one. The created session becomes the default for subsequent tool calls.',
      {
        workspace_cwd: z
          .string()
          .optional()
          .describe('Workspace path. Defaults to daemon primary workspace.'),
        model_service_id: z
          .string()
          .optional()
          .describe('Model service to use.'),
        session_id: z
          .string()
          .optional()
          .describe('UUID v1-v5 to assign to the new session.'),
        session_scope: z
          .enum(['single', 'thread'])
          .optional()
          .describe('Session scope.'),
      },
      handler(async (args) => {
        // 【補足】createOrAttachSession は daemon の「セッション作成または既存への接続」API。
        // workspace_cwd 省略時は bin.ts の QWEN_WORKSPACE_CWD 由来の state.workspaceCwd を使う。
        const session = await state.client.createOrAttachSession({
          workspaceCwd: args.workspace_cwd ?? state.workspaceCwd,
          sessionId: args.session_id,
          modelServiceId: args.model_service_id,
          sessionScope: args.session_scope,
        });
        // Stop old SSE only after new session is confirmed
        // 新しいセッションが確定してから古い SSE を止める
        // 【補足】作成に失敗した場合に、既存セッションの SSE まで失わないようにするための順序。
        if (
          state.defaultSessionId &&
          state.defaultSessionId !== session.sessionId
        ) {
          stopEventStream(state, state.defaultSessionId);
        }
        state.defaultSessionId = session.sessionId;
        // Start persistent SSE connection for this session
        // このセッションの常時 SSE 接続を開始する
        startEventStream(state, session.sessionId);
        return formatJsonResult(session);
      }),
    ),

    tool(
      'session_load',
      'Restore a persisted session with SSE history replay. Sets the loaded session as the default.',
      {
        session_id: z.string().describe('Session ID to restore.'),
        workspace_cwd: z.string().optional().describe('Workspace path.'),
      },
      handler(async (args) => {
        const result = await state.client.loadSession(args.session_id, {
          workspaceCwd: args.workspace_cwd ?? state.workspaceCwd,
        });
        // Stop old SSE only after load is confirmed
        // 読み込み（load）が確定してから古い SSE を止める
        if (
          state.defaultSessionId &&
          state.defaultSessionId !== result.sessionId
        ) {
          stopEventStream(state, state.defaultSessionId);
        }
        state.defaultSessionId = result.sessionId;
        startEventStream(state, result.sessionId);
        return formatJsonResult(result);
      }),
    ),

    tool(
      'session_resume',
      'Restore a session without history replay. Sets the resumed session as the default.',
      {
        session_id: z.string().describe('Session ID to resume.'),
        workspace_cwd: z.string().optional().describe('Workspace path.'),
      },
      handler(async (args) => {
        const result = await state.client.resumeSession(args.session_id, {
          workspaceCwd: args.workspace_cwd ?? state.workspaceCwd,
        });
        // Stop old SSE only after resume is confirmed
        // 再開（resume）が確定してから古い SSE を止める
        if (
          state.defaultSessionId &&
          state.defaultSessionId !== result.sessionId
        ) {
          stopEventStream(state, state.defaultSessionId);
        }
        state.defaultSessionId = result.sessionId;
        startEventStream(state, result.sessionId);
        return formatJsonResult(result);
      }),
    ),

    tool(
      'session_close',
      'Force-close a live session.',
      {
        session_id: z
          .string()
          .optional()
          .describe('Session ID. Uses default session if omitted.'),
      },
      handler(async (args) => {
        const sessionId = resolveSessionId(state, args.session_id);
        try {
          await state.client.closeSession(sessionId);
        } finally {
          // Always clean up SSE even if closeSession throws
          // closeSession が例外を投げても SSE は必ず片付ける
          // 【補足】try/finally なので、例外は呼び出し元（handler ラッパー）に伝わりつつ後始末は実行される。
          stopEventStream(state, sessionId);
          if (state.defaultSessionId === sessionId) {
            state.defaultSessionId = undefined;
          }
        }
        return formatJsonResult({ ok: true, sessionId });
      }),
    ),

    tool(
      'session_update_metadata',
      'Update session metadata such as display name.',
      {
        session_id: z
          .string()
          .optional()
          .describe('Session ID. Uses default session if omitted.'),
        display_name: z
          .string()
          .optional()
          .describe('New display name for the session.'),
      },
      handler(async (args) => {
        const sessionId = resolveSessionId(state, args.session_id);
        const result = await state.client.updateSessionMetadata(sessionId, {
          displayName: args.display_name,
        });
        return formatJsonResult(result);
      }),
    ),

    tool(
      'session_list',
      'List live sessions for a workspace.',
      {
        workspace_cwd: z
          .string()
          .describe('Workspace path to list sessions for.'),
      },
      handler(async (args) => {
        const sessions = await state.client.listWorkspaceSessions(
          args.workspace_cwd,
        );
        return formatJsonResult({ sessions });
      }),
    ),

    tool(
      'session_set_model',
      'Switch the active model for a session.',
      {
        model_id: z.string().describe('Model ID to switch to.'),
        session_id: z
          .string()
          .optional()
          .describe('Session ID. Uses default session if omitted.'),
      },
      handler(async (args) => {
        const sessionId = resolveSessionId(state, args.session_id);
        const result = await state.client.setSessionModel(
          sessionId,
          args.model_id,
        );
        return formatJsonResult(result);
      }),
    ),

    tool(
      'session_context',
      'Get the current session model/mode/config state.',
      {
        session_id: z
          .string()
          .optional()
          .describe('Session ID. Uses default session if omitted.'),
      },
      handler(async (args) => {
        const sessionId = resolveSessionId(state, args.session_id);
        const result = await state.client.sessionContext(sessionId);
        return formatJsonResult(result);
      }),
    ),
  ];
}
