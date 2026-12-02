/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（外部チャット）で「最近観測した連絡先」（発言したユーザーや
// そのグループ・トピック）の一覧を返す読み取り専用 HTTP ルートを登録する。
//   GET /workspace/channel/observed-contacts                プライマリワークスペース
//   GET /workspaces/:workspace/channel/observed-contacts    URL で指定したワークスペース
// データはチャネルワーカー（../../commands/channel/daemon-worker.ts）がメッセージ受信時に
// ObservedChannelContactStore（../../commands/channel/observed-contact-store.ts）へ記録したもの。
// 呼び出し元は packages/cli/src/serve/server.ts の `registerWorkspaceChannelObservedContactRoutes`。
// Web Shell では、スケジュールタスクの配信先選択などで使われる
// （packages/web-shell/client/daemon/workspace/actions.ts）。

import type { Application, Request, Response } from 'express';
import { daemonObservedContactsPath } from '../../commands/channel/runtime.js';
import {
  OBSERVED_CONTACT_MAX_FRESH_WITHIN_SECONDS,
  ObservedChannelContactStore,
} from '../../commands/channel/observed-contact-store.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
  sendConversationRuntimeUnavailable,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

// 【補足】server.ts から注入される依存。
// - primaryWorkspace: プライマリワークスペースのパス（`/workspace/...` ルート用）
// - isWorkspaceTrusted: プライマリワークスペースが信頼済みか（false なら 403）
// - captureGenerationAssertion: ワークスペース世代を捕捉し「まだ開いているか」を検査する関数を返す
// - conversationRuntimeActivity: 内部の Conversations ランタイム上の処理を数えるゲート
interface RegisterWorkspaceChannelObservedContactRoutesDeps {
  primaryWorkspace: string;
  workspaceRegistry: WorkspaceRegistry;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
}

// 【補足】既定の鮮度: 直近 7 日以内に観測された連絡先だけを返す（秒単位）。
const DEFAULT_FRESH_WITHIN_SECONDS = 7 * 24 * 60 * 60;

// 【補足】クエリ `freshWithinSeconds` を解析する。省略時は既定値、
// 1〜OBSERVED_CONTACT_MAX_FRESH_WITHIN_SECONDS（365 日）の整数以外は undefined（＝不正）を返す。
// Number.isSafeInteger で、桁数の多い数字列による精度落ちも弾いている。
function parseFreshWithinSeconds(req: Request): number | undefined {
  const raw = req.query['freshWithinSeconds'];
  if (raw === undefined) return DEFAULT_FRESH_WITHIN_SECONDS;
  if (typeof raw !== 'string' || !/^\d+$/u.test(raw)) return undefined;
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > OBSERVED_CONTACT_MAX_FRESH_WITHIN_SECONDS
  ) {
    return undefined;
  }
  return value;
}

// 【補足】連絡先一覧を読み出して応答する共通処理。
//   1. キャッシュ禁止（no-store）と MIME スニッフィング禁止（nosniff）のヘッダーを付ける
//   2. 鮮度パラメーターを検証（不正なら 400）
//   3. 世代チェック → ストアのファイルを同期的に読み出し → 再度世代チェック
//      （読み出し中にワークスペースが閉じられた場合に、古いデータを返さないため）
//   4. 世代クローズなら専用の応答、それ以外の失敗は詳細を伏せた 500
//      （連絡先には個人を特定し得る ID が含まれるので、エラー文にも出さない【推測】）
function sendContacts(
  req: Request,
  res: Response,
  workspaceCwd: string,
  assertGenerationOpen?: () => void,
): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const freshWithinSeconds = parseFreshWithinSeconds(req);
  if (freshWithinSeconds === undefined) {
    res.status(400).json({
      error: `freshWithinSeconds must be an integer from 1 to ${OBSERVED_CONTACT_MAX_FRESH_WITHIN_SECONDS}.`,
      code: 'invalid_freshness',
    });
    return;
  }
  try {
    assertGenerationOpen?.();
    const store = new ObservedChannelContactStore(
      daemonObservedContactsPath(workspaceCwd),
    );
    const contacts = store.list({ freshWithinSeconds });
    assertGenerationOpen?.();
    res.status(200).json(contacts);
  } catch (error) {
    if (sendGenerationClosedError(res, error)) return;
    process.stderr.write(
      'qwen serve: observed channel contacts unavailable.\n',
    );
    res.status(500).json({
      error: 'Observed channel contacts are unavailable.',
      code: 'channel_observed_contacts_unavailable',
    });
  }
}

// 【補足】ルートの登録関数。server.ts から無条件に呼ばれる。
export function registerWorkspaceChannelObservedContactRoutes(
  app: Application,
  deps: RegisterWorkspaceChannelObservedContactRoutesDeps,
): void {
  // 【補足】プライマリワークスペース版。`isWorkspaceTrusted?.() === false` は、関数が無い場合
  // （undefined）を「信頼済み扱い」にし、明示的に false のときだけ拒否する書き方。
  app.get('/workspace/channel/observed-contacts', (req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    sendContacts(
      req,
      res,
      deps.primaryWorkspace,
      deps.captureGenerationAssertion?.(),
    );
  });

  // 【補足】URL 指定ワークスペース版。内部の Conversations ランタイム（provenance が
  // 'live-conversation'）では、処理を ConversationRuntimeActivityGate.run() で包み、
  // デーモン終了（drain）中なら 503 daemon_draining を返す。それ以外の例外は再スローして
  // Express のエラーハンドラーに任せる。世代チェックにはランタイム自身の generationGuard を使う。
  app.get(
    '/workspaces/:workspace/channel/observed-contacts',
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      if (
        runtime.provenance === 'live-conversation' &&
        !deps.conversationRuntimeActivity
      ) {
        sendConversationRuntimeUnavailable(res);
        return;
      }
      const send = async () =>
        sendContacts(req, res, runtime.workspaceCwd, () =>
          runtime.generationGuard?.assertOpen(),
        );
      if (
        runtime.provenance === 'live-conversation' &&
        deps.conversationRuntimeActivity
      ) {
        try {
          await deps.conversationRuntimeActivity.run(send);
        } catch (error) {
          if (
            error &&
            typeof error === 'object' &&
            (error as { code?: unknown }).code === 'daemon_draining'
          ) {
            res.status(503).json({
              error: 'The daemon is draining and no longer accepts work.',
              code: 'daemon_draining',
            });
            return;
          }
          throw error;
        }
        return;
      }
      await send();
    },
  );
}
