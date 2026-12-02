/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Arena wrapper around AgentChatContent. Resolves the selected agent
 * from AgentViewContext; the content component owns live-state reads
 * and the Ctrl+F embedded-shell toggle.
 *
 * 日本語
 * AgentChatContent を包む Arena 用ラッパー。選択中のエージェントを AgentViewContext から
 * 解決する。ライブ状態の読み取りと Ctrl+F による埋め込みシェル切り替えは中身のコンポーネントが担う。
 */

// 【補足】このファイルの役割:
// - packages/cli/src/ui/layouts/DefaultAppLayout.tsx から、アクティブなエージェントタブの本文として
//   `<AgentChatView agentId={activeView} />` の形で描画される。
// - agentId から AgentViewContext 内のエージェント（interactiveAgent と core）を探し、
//   見つからなければ AgentChatMissing を、見つかれば AgentChatContent を表示する。
// - タブ単位の ErrorBoundary で描画エラーを封じ込め、1 タブの不具合でセッション全体が
//   落ちないようにしている（#9290）。

import { Box, Text } from 'ink';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  useAgentViewState,
  useAgentViewActions,
} from '../../contexts/AgentViewContext.js';
import { ErrorBoundary } from '../shared/ErrorBoundary.js';
import { theme } from '../../semantic-colors.js';
import { sanitizeTerminalText } from '../../utils/textUtils.js';
import { AgentChatContent, AgentChatMissing } from './AgentChatContent.js';

const debugLogger = createDebugLogger('AGENT_TAB_RENDER');

interface AgentChatViewProps {
  agentId: string;
}

export const AgentChatView = ({ agentId }: AgentChatViewProps) => {
  const { agents } = useAgentViewState();
  const { setAgentShellFocused } = useAgentViewActions();
  const agent = agents.get(agentId);

  const interactiveAgent = agent?.interactiveAgent;
  const core = interactiveAgent?.getCore();

  if (!agent || !interactiveAgent || !core) {
    return <AgentChatMissing label={`Agent "${agentId}" not found.`} />;
  }

  return (
    // Non-fatal per-tab containment (#9290): the app-level boundary is
    // FATAL — a render error that reaches it logs [FATAL_RENDER_ERROR]
    // and exits the whole session. An errored or incomplete teammate
    // whose transcript throws during render must degrade THIS tab only,
    // keeping the session and the other tabs alive. Keyed by agentId so
    // switching tabs starts from fresh boundary state: one crashed tab
    // must not strand every later tab in its fallback.
    //
    // 日本語
    // タブ単位の非致命的な封じ込め（#9290）。アプリ全体の境界は致命的（FATAL）扱いで、
    // そこに到達した描画エラーは [FATAL_RENDER_ERROR] を記録してセッション全体を終了させる。
    // エラー状態や未完了のチームメイトの会話履歴が描画中に例外を投げても、劣化するのは
    // このタブだけにして、セッションと他のタブは生かしておく。agentId をキーにすることで、
    // タブ切り替え時に境界の状態が新しくなる（1 つのタブがクラッシュしても、以降のタブが
    // すべてフォールバック表示に取り残されることがない）。
    // 【補足】ErrorBoundary は React の「エラー境界」。子の描画中の例外を捕まえて fallback を表示する
    // （Java の try-catch を UI ツリーに適用するイメージ）。key を変えると React は別物として再生成する。
    <ErrorBoundary
      key={agentId}
      fallback={(error) => (
        <Box flexDirection="column" paddingX={1}>
          <Text color={theme.status.error} bold>
            Something went wrong while rendering this agent tab.
          </Text>
          <Text color={theme.text.secondary}>
            {sanitizeTerminalText(error.message)}
          </Text>
          <Text color={theme.text.secondary} dimColor>
            The session is still running; other tabs are unaffected.
          </Text>
          <Text color={theme.text.secondary} dimColor>
            Switch to another tab and back to retry rendering this tab.
          </Text>
          <Text color={theme.text.secondary} dimColor>
            Set QWEN_DEBUG_LOG_FILE=1 and reproduce for a full log.
          </Text>
        </Box>
      )}
      onError={(error, info) => {
        // The crashed content can no longer own the embedded-shell focus:
        // it is the only production writer of the flag and it deliberately
        // never clears it on unmount (React error #185). Clear it here —
        // componentDidCatch runs in the commit phase, so this update is
        // safe. The tab-switch resets cover normal navigation, but while
        // the flag is stale the tab bar swallows left/right — the only
        // escape — so a crash is exactly when only this hook can release
        // the lock (#9290 review).
        //
        // 日本語
        // クラッシュした中身は、もう埋め込みシェルのフォーカスを管理できない。中身はこのフラグの
        // 唯一の本番での書き込み元で、しかもアンマウント時に意図的にクリアしない（React エラー #185 回避）。
        // そこでここでクリアする。componentDidCatch はコミットフェーズで実行されるので、この更新は安全。
        // 通常の移動はタブ切り替え時のリセットで対処されるが、フラグが古いままだとタブバーが
        // 左右キー（唯一の脱出手段）を飲み込んでしまう。つまりクラッシュ時こそ、このフックだけが
        // ロックを解除できる（#9290 のレビュー指摘）。
        setAgentShellFocused(false);
        debugLogger.error(
          `[AGENT_TAB_RENDER_ERROR] agentId=${agentId} ${error.message}\n${info.componentStack ?? ''}\n${error.stack ?? ''}`,
        );
      }}
    >
      <AgentChatContent
        core={core}
        interactiveAgent={interactiveAgent}
        instanceKey={agentId}
        modelName={agent.modelName}
      />
    </ErrorBoundary>
  );
};
