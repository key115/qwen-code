// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedChildSessionView } from './ManagedChildSessionView';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import {
  diagnosticContext,
  diagnosticResources,
  diagnosticStats,
  diagnosticTrace,
} from './managed-diagnostics.test-fixtures';

// 【補足】このファイルの役割: マネージドモードで子セッション（サブエージェント等の派生セッション）を表示する
// ManagedChildSessionView.tsx のテスト。診断パネル（Session diagnostics）を開いた状態で、
// 実行中ターン（activeTurnId）やワークスペースのコンテキストリビジョン（contextRevision）が変わったら、
// コンテキスト使用量（getContextUsage）を再取得することを検証する。
// 呼び出し元は ManagedSessionsPage.tsx。
// 【補足】useManagedSession が返すセッション要約をテスト中に書き換えられるよう、vi.hoisted で可変オブジェクトとして持つ。
const state = vi.hoisted(() => ({
  summary: {
    sessionId: 's1',
    title: 'Child',
    phase: 'agent_running',
    activeTurnId: 'turn-1',
    compactionRevision: 1,
    workspace: { contextRevision: 1 },
    capabilities: { diagnostics: true },
  },
}));
// 【補足】セッション購読フックをモックし、state.summary を返すだけにする（実際の SSE 通信はしない）。
vi.mock('./use-managed-session', () => ({
  useManagedSession: () => ({
    summary: state.summary,
    events: [],
    loading: false,
  }),
}));
// 【補足】メッセージ一覧の描画はこのテストの関心外なので何も描画しないコンポーネントに差し替える。
vi.mock('../MessageList', () => ({ MessageList: () => null }));

describe('ManagedChildSessionView diagnostics', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  // 【補足】it.each で 'turn'（ターン変更）と 'context'（コンテキストリビジョン変更）の 2 ケースを同じ手順で検証する。
  // Java 版プロバイダーを基に diagnostics だけをモックに差し替え、再描画後に getContextUsage が 2 回目呼ばれることを確認する。
  it.each(['turn', 'context'])(
    'refreshes child context after the %s revision changes',
    async (change) => {
      state.summary.activeTurnId = 'turn-1';
      state.summary.workspace.contextRevision = 1;
      const getContextUsage = vi.fn().mockResolvedValue(diagnosticContext);
      const provider = {
        ...createJavaManagedAgentProvider({
          baseUrl: 'https://product.example',
          productScope: 'tenant:actor',
          fetch: vi.fn(),
        }),
        diagnostics: {
          getContextUsage,
          getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
          getResources: vi.fn().mockResolvedValue(diagnosticResources),
          listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
        },
      };
      const render = async () =>
        act(async () =>
          root.render(
            <I18nProvider language="en">
              <ManagedChildSessionView
                provider={provider}
                clientId="actor"
                sessionId="s1"
                onClose={vi.fn()}
                restoreFocus={vi.fn()}
              />
            </I18nProvider>,
          ),
        );
      await render();
      const trigger = [
        ...document.querySelectorAll<HTMLButtonElement>('button'),
      ].find((button) => button.textContent === 'Session diagnostics')!;
      await act(async () => trigger.click());
      expect(getContextUsage).toHaveBeenCalledTimes(1);
      if (change === 'turn') state.summary.activeTurnId = 'turn-2';
      else state.summary.workspace.contextRevision = 2;
      await render();
      expect(getContextUsage).toHaveBeenCalledTimes(2);
    },
  );
});
