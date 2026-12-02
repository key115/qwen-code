/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler, Response } from 'express';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  detectFromLoopback,
  parseClientIdHeader,
  parsePermissionVoteBody,
} from '../server/request-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import { requireSessionRuntime } from './session-runtime.js';

// 【補足】このファイルの役割: エージェントがツール実行前などに求める「権限確認（permission request）」へ
// クライアント（Web Shell、IDE、SDK など）が回答（投票: vote）するための HTTP ルートを登録する。
//   POST /session/:id/permission/:requestId : セッションを指定して回答（そのセッションのランタイムへ転送）
//   POST /permission/:requestId             : requestId だけで回答（プライマリのブリッジへ転送）
// 複数クライアントが同じ要求に回答し得るため、最初の有効な回答だけが採用され、
// 遅れた回答や存在しない requestId は 404 になる。
// 登録元は packages/cli/src/serve/server.ts（registerPermissionRoutes 呼び出し）。

// 【補足】回答処理で起きた例外を HTTP レスポンスへ変換する関数の型（server.ts 側で実装を注入する）。
type SendPermissionVoteError = (
  res: Response,
  err: unknown,
  ctx: { route: string; sessionId?: string },
) => void;

interface RegisterPermissionRoutesDeps {
  bridge: AcpSessionBridge;
  workspaceRegistry: WorkspaceRegistry;
  daemonLog?: DaemonLogger;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  sendPermissionVoteError: SendPermissionVoteError;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
}

export function registerPermissionRoutes(
  app: Application,
  deps: RegisterPermissionRoutesDeps,
): void {
  const {
    bridge,
    workspaceRegistry,
    daemonLog,
    mutate,
    sendPermissionVoteError,
  } = deps;

  // 【補足】セッション指定版の処理の流れ:
  //   1. ボディ（回答内容）と任意の X-Qwen-Client-Id ヘッダーを解析（不正なら各ヘルパーが 400 を返し、
  //      undefined / null が返るので即 return）
  //   2. requireSessionRuntime でセッションが属するワークスペースのランタイムを特定
  //   3. Conversations 用の内部ランタイム（live-conversation）なら、ドレインと競合しないよう
  //      アクティビティゲートの内側で回答を処理する
  //   4. 採用されなければ 404、採用されれば 200 {}
  app.post('/session/:id/permission/:requestId', mutate(), async (req, res) => {
    const sessionId = req.params['id'];
    const requestId = req.params['requestId'];
    const response = parsePermissionVoteBody(req, res);
    if (response === undefined) return;
    const clientId = parseClientIdHeader(req, res);
    if (clientId === null) return;
    // Thread the kernel-stamped peer-IP loopback bit through the bridge
    // context so the `local-only` policy can gate votes by transport.
    // カーネルが付与した接続元 IP に基づく「ループバック経由か」のフラグをブリッジのコンテキストへ渡し、
    // `local-only` ポリシーが通信経路によって回答を制限できるようにする。
    // 【補足】detectFromLoopback は X-Forwarded-For などの偽造可能なヘッダーを見ず、ソケットの
    // remoteAddress だけで判定する（安全側に倒す）。
    const fromLoopback = detectFromLoopback(req);
    const context = {
      ...(clientId !== undefined ? { clientId } : {}),
      fromLoopback,
    };
    let accepted: boolean;
    try {
      const runtime = requireSessionRuntime({
        sessionId,
        route: 'POST /session/:id/permission/:requestId',
        res,
        workspaceRegistry,
        daemonLog,
        details: { requestId },
      });
      if (!runtime) return;
      const respond = async () =>
        runtime.bridge.respondToSessionPermission(
          sessionId,
          requestId,
          response,
          context,
        );
      if (isInternalWorkspaceRuntime(runtime)) {
        if (!deps.conversationRuntimeActivity) {
          throw new Error(
            'Conversations runtime activity gate is unavailable.',
          );
        }
        accepted = await deps.conversationRuntimeActivity.run(respond);
      } else {
        accepted = await respond();
      }
    } catch (err) {
      sendPermissionVoteError(res, err, {
        route: 'POST /session/:id/permission/:requestId',
        sessionId,
      });
      return;
    }
    if (!accepted) {
      res.status(404).json({
        error: 'No pending permission request for session',
        sessionId,
        requestId,
      });
      return;
    }
    res.status(200).json({});
  });

  // 【補足】requestId のみの旧来（セッション非指定）版。プライマリワークスペースのブリッジへ直接回答する
  // 同期処理（respondToPermission は Promise を返さない）。
  app.post('/permission/:requestId', mutate(), (req, res) => {
    const requestId = req.params['requestId'];
    const response = parsePermissionVoteBody(req, res);
    if (response === undefined) return;
    const clientId = parseClientIdHeader(req, res);
    if (clientId === null) return;
    // Same loopback bit threading as the session-scoped route above.
    // 上のセッション指定ルートと同様に、ループバック判定フラグをコンテキストへ渡す。
    const fromLoopback = detectFromLoopback(req);
    const context = {
      ...(clientId !== undefined ? { clientId } : {}),
      fromLoopback,
    };
    let accepted: boolean;
    try {
      accepted = bridge.respondToPermission(requestId, response, context);
    } catch (err) {
      sendPermissionVoteError(res, err, {
        route: 'POST /permission/:requestId',
      });
      return;
    }
    if (!accepted) {
      // Either the requestId never existed or another client already won
      // the race. Stage 1 doesn't distinguish — both surface as 404.
      // requestId が最初から存在しなかったか、別のクライアントが先に回答して競争に勝ったかのどちらか。
      // Stage 1（初期実装段階）では両者を区別せず、どちらも 404 として返す。
      res
        .status(404)
        .json({ error: 'No pending permission request', requestId });
      return;
    }
    res.status(200).json({});
  });
}
