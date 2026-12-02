import { useEffect, useMemo } from 'react';
import type { AtMentionWorkspaceActions } from '../../hooks/useAtMentionSources';
import { useI18n } from '../../i18n';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';

// 【補足】このファイルの役割: マネージドセッションで使える MCP サーバー一覧を、入力欄の
// 「@ メンション」補完（At Mention）向けのアクション（AtMentionWorkspaceActions）として提供する
// React フック useManagedMcp を定義する。
// 主な呼び出し元: ManagedSessionsPage.tsx（ファイル参照アクションと合成して入力欄へ渡す）。
// 補完 UI 側は hooks/useAtMentionSources.ts が loadMcpStatus() を呼び出して候補を表示する。
// MCP サーバーの有効/無効を変更する管理機能は別フック use-managed-mcp-management.ts が担う。

// 【補足】引数 catalogScope は、同じセッションでもカタログを取り直したいときに変える追加キー
// （呼び出し元では interactive フラグの文字列を渡している）。戻り値は API 未対応または
// セッション未選択なら undefined。
export function useManagedMcp(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  catalogScope = '',
) {
  const { t } = useI18n();
  // 【補足】scope.key は補完候補キャッシュの識別子（scopeKey）。managedRequestId() でランダム値を
  // 混ぜているため、依存値が変わって scope が作り直されるたびに必ず別キーになり、
  // 補完側の古いキャッシュが再利用されない。active / requests はアンマウント後の応答破棄と
  // 実行中リクエストの中断に使う。
  const scope = useMemo(
    () => ({
      key: JSON.stringify([
        provider.storageKey,
        clientId,
        sessionId,
        catalogScope,
        managedRequestId(),
      ]),
      active: false,
      requests: new Set<AbortController>(),
    }),
    [provider, clientId, sessionId, catalogScope],
  );
  // 【補足】scope が有効な間だけ要求を受け付け、アンマウントや scope 切替時に実行中の要求を中断する。
  useEffect(() => {
    scope.active = true;
    return () => {
      scope.active = false;
      for (const request of scope.requests) request.abort();
      scope.requests.clear();
    };
  }, [scope]);

  return useMemo<AtMentionWorkspaceActions | undefined>(() => {
    const api = provider.mcp;
    if (!api || !sessionId) return undefined;
    return {
      scopeKey: scope.key,
      // 【補足】MCP カタログを取得し、補完候補の形式（kind: 'mcp_server'）に変換して返す。
      // description にはツール/リソース/プロンプトの件数と探索（discovery）状態を
      // i18n 文字列で埋め込む。`'mcp_server' as const` はリテラル型として固定する指定
      // （単なる string 型に広がるのを防ぐ。Java の enum 定数に近い使い方）。
      async loadMcpStatus() {
        if (!scope.active) throw new Error('MCP Session changed.');
        const abort = new AbortController();
        scope.requests.add(abort);
        try {
          const catalog = await api.list(sessionId, {
            clientId,
            signal: abort.signal,
          });
          abort.signal.throwIfAborted();
          // 【補足】応答が別セッションのものなら取り違えとして拒否する。
          if (catalog.session_id !== sessionId)
            throw new Error('MCP catalog Session identity mismatch.');
          return {
            servers: catalog.servers.map((server) => ({
              kind: 'mcp_server' as const,
              name: server.server_id,
              disabled: false,
              resourceCount: server.resources.length,
              description: t('managed.mcp.catalog', {
                tools: server.tools.length,
                toolsState: t(
                  `managed.mcp.discovery.${server.discovery.tools}`,
                ),
                resources: server.resources.length,
                resourcesState: t(
                  `managed.mcp.discovery.${server.discovery.resources}`,
                ),
                prompts: server.prompts.length,
                promptsState: t(
                  `managed.mcp.discovery.${server.discovery.prompts}`,
                ),
              }),
            })),
          };
        } finally {
          scope.requests.delete(abort);
        }
      },
    };
  }, [provider.mcp, clientId, sessionId, scope, t]);
}
