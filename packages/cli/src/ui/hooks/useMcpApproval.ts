/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロジェクト由来の MCP サーバー設定（`.mcp.json` や `.qwen/settings.json`）を
// 起動時にユーザーへ確認する「MCP サーバー承認ダイアログ」の状態管理フック（セキュリティ機能）。
// リポジトリを clone しただけで任意のコマンドが MCP サーバーとして実行されるのを防ぐため、こうした
// 「ゲート対象（gated）」のサーバーは承認されるまで接続しない。承認結果は設定のハッシュと紐づけて永続化され
// （config/mcpApprovals.ts）、設定内容が変わると再び承認待ちになる。
// 主な呼び出し元: ui/AppContainer.tsx、ui/opentui/opentui-app-shell.tsx。PendingMcpServer 型は
// ui/components/mcp/MCPServerApprovalDialog.tsx や ui/opentui/dialogs-confirm.tsx が参照する。
// ui/hooks/use-project-hooks-approval.ts はプロジェクトフック向けに同じ考え方を適用したもの。
import { useState, useCallback, useEffect } from 'react';
import type {
  Config,
  MCPServerConfig,
  McpServerScope,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode, isGatedMcpScope } from '@qwen-code/qwen-code-core';
import { loadMcpApprovals } from '../../config/mcpApprovals.js';
import { McpApprovalChoice } from '../components/mcp/MCPServerApprovalDialog.js';
import { appEvents, AppEvent } from '../../utils/events.js';

export interface PendingMcpServer {
  name: string;
  config: MCPServerConfig;
  /** One-line transport/config summary for display. （表示用の、トランスポート／設定の 1 行要約。） */
  summary: string;
  /** Human-readable origin of the config (e.g. `.mcp.json`), for the dialog. （ダイアログ表示用の、設定の出所。例: `.mcp.json`） */
  source: string;
}

/** Where a gated server's config came from, for display in the approval dialog. （ゲート対象サーバーの設定がどこから来たか。承認ダイアログでの表示用。） */
function sourceLabel(scope: McpServerScope | undefined): string {
  switch (scope) {
    case 'workspace':
      return '.qwen/settings.json';
    case 'project':
    default:
      return '.mcp.json';
  }
}

// 【補足】MCP サーバー設定を 1 行に要約する。トランスポートの種類で分岐:
//   httpUrl → "(http)"（Streamable HTTP）、url → "(sse)"（Server-Sent Events）、command → "(stdio)"（子プロセス起動）。
// env / headers はキー名だけを表示し、値（API キー等の秘密情報の可能性）は表示しない。
// 例: "npx -y some-server (stdio) [env: API_KEY]"
function summarize(config: MCPServerConfig): string {
  let summary: string;
  if (config.httpUrl) {
    summary = `${config.httpUrl} (http)`;
  } else if (config.url) {
    summary = `${config.url} (sse)`;
  } else if (config.command) {
    summary =
      `${config.command} ${config.args?.join(' ') ?? ''} (stdio)`.replace(
        /\s+\(/,
        ' (',
      );
  } else {
    summary = '(unknown transport)';
  }

  const details: string[] = [];
  if (config.env && Object.keys(config.env).length > 0) {
    details.push(`env: ${Object.keys(config.env).join(', ')}`);
  }
  if (config.headers && Object.keys(config.headers).length > 0) {
    details.push(`headers: ${Object.keys(config.headers).join(', ')}`);
  }
  return details.length > 0 ? `${summary} [${details.join('; ')}]` : summary;
}

/**
 * Drives the interactive startup approval dialog for gated MCP servers — project
 * `.mcp.json` and workspace `.qwen/settings.json` (issue #4615). On mount it
 * computes the queue of `pending` gated servers; the dialog asks about them one
 * at a time. Approving persists the decision (bound to the config hash), un-gates
 * the server for this session, and re-runs discovery so it connects; rejecting
 * persists a `rejected` decision and leaves it disconnected.
 *
 * Non-interactive sessions never render this hook. They still receive the
 * loader's pending set so discovery can skip gated servers without prompting.
 *
 * 日本語
 * ゲート対象の MCP サーバー（プロジェクトの `.mcp.json` とワークスペースの `.qwen/settings.json`。issue #4615）
 * に対する、起動時の対話的な承認ダイアログを制御する。マウント時に承認待ち（`pending`）のゲート対象サーバーの
 * キューを計算し、ダイアログは 1 つずつ確認していく。承認すると判断を（設定のハッシュに紐づけて）永続化し、
 * このセッションでのゲートを解除し、接続されるよう検出（discovery）を再実行する。拒否すると `rejected` を永続化し、
 * 未接続のままにする。
 *
 * 非対話セッションではこのフックは描画されない。それでもローダーの承認待ち集合は受け取るので、
 * 検出処理は確認なしにゲート対象サーバーをスキップできる。
 */
export const useMcpApproval = (config: Config) => {
  const [queue, setQueue] = useState<PendingMcpServer[]>([]);

  // Recompute the pending-approval queue from the authoritative sources (the
  // live server map + persisted approvals). Reused for both the initial mount
  // and mid-session recomputes triggered by a settings hot-reload.
  //
  // 日本語
  // 信頼できる情報源（実際のサーバー一覧 + 永続化された承認情報）から承認待ちキューを計算し直す。
  // 初回マウント時と、設定のホットリロードによるセッション途中の再計算の両方で使う。
  // 【補足】YOLO モード（すべて自動承認）の場合は確認不要なので空キューを返す。
  // Object.entries(...) で [名前, 設定] の組の配列にし、ゲート対象かつ pending のものだけ残す。
  const computePending = useCallback((): PendingMcpServer[] => {
    if (config.getApprovalMode() === ApprovalMode.YOLO) return [];
    const servers = config.getMcpServers() ?? {};
    const approvals = loadMcpApprovals();
    const root = config.getWorkingDir();
    return Object.entries(servers)
      .filter(([, c]) => isGatedMcpScope(c.scope))
      .filter(([name, c]) => approvals.getState(root, name, c) === 'pending')
      .map(([name, c]) => ({
        name,
        config: c,
        summary: summarize(c),
        source: sourceLabel(c.scope),
      }));
  }, [config]);

  // Initial queue at startup.
  // 起動時の初期キュー。
  useEffect(() => {
    setQueue(computePending());
  }, [computePending]);

  // A hot-reload may push a gated server into `pending` mid-session (e.g. an
  // edit invalidated its hash-bound approval). Re-evaluate so the dialog pops
  // immediately instead of only at startup. Servers the user has since
  // approved/rejected are filtered out by `computePending` reading the
  // persisted file, so this never re-prompts a settled decision. See #4615.
  //
  // 日本語
  // ホットリロードによって、セッションの途中でゲート対象サーバーが `pending` になることがある
  // （例: 編集によってハッシュに紐づいた承認が無効になった）。起動時だけでなく即座にダイアログを出せるよう再評価する。
  // ユーザーが既に承認／拒否したサーバーは `computePending` が永続化ファイルを読んで除外するので、
  // 決着済みの判断を再度尋ねることはない。#4615 を参照。
  useEffect(() => {
    const onPendingChanged = () => {
      setQueue(computePending());
    };
    appEvents.on(AppEvent.McpPendingApprovalChanged, onPendingChanged);
    return () => {
      appEvents.off(AppEvent.McpPendingApprovalChanged, onPendingChanged);
    };
  }, [computePending]);

  // 【補足】承認したサーバーをこのセッションで使えるようにし、ツール検出（discoverToolsForServer）を再実行して接続する。
  // 失敗時は DEBUG 環境変数があるときだけコンソールに出力する。`?.` を多段に使い、メソッドが無い場合も安全に無視する。
  const reconnect = useCallback(
    (name: string) => {
      config.approveMcpServerForSession(name);
      const registry = config.getToolRegistry();
      void registry
        ?.discoverToolsForServer?.(name)
        ?.catch?.((error: unknown) => {
          if (process.env['DEBUG']) {
            // eslint-disable-next-line no-console
            console.error(`MCP reconnect failed for ${name}:`, error);
          }
        });
    },
    [config],
  );

  // 【補足】ダイアログでの選択を処理する。
  //   APPROVE_ALL: キュー内の全サーバーを承認・再接続し、キューを空にする。
  //   APPROVE: 先頭のサーバーだけ承認・再接続する。
  //   それ以外（拒否）: 先頭のサーバーを rejected として保存する。
  // いずれも処理後に先頭を取り除き、次のサーバーの確認に進む（キューが空になるとダイアログが閉じる）。
  const handleMcpApprovalSelect = useCallback(
    async (choice: McpApprovalChoice) => {
      const approvals = loadMcpApprovals();
      const root = config.getWorkingDir();
      const current = queue[0];
      if (!current) {
        return;
      }
      if (choice === McpApprovalChoice.APPROVE_ALL) {
        for (const server of queue) {
          await approvals.setState(
            root,
            server.name,
            server.config,
            'approved',
          );
          reconnect(server.name);
        }
        setQueue([]);
        return;
      }
      if (choice === McpApprovalChoice.APPROVE) {
        await approvals.setState(
          root,
          current.name,
          current.config,
          'approved',
        );
        reconnect(current.name);
      } else {
        await approvals.setState(
          root,
          current.name,
          current.config,
          'rejected',
        );
      }
      setQueue((q) => q.slice(1));
    },
    [config, queue, reconnect],
  );

  return {
    isMcpApprovalDialogOpen: queue.length > 0,
    currentMcpApproval: queue[0],
    pendingMcpApprovals: queue,
    mcpApprovalRemaining: Math.max(0, queue.length - 1),
    handleMcpApprovalSelect,
  };
};
