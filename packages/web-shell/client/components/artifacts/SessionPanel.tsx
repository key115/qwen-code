import { DaemonSessionProvider } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../../constants/sessions';
import { ChatPane } from '../ChatPane';
import type { TurnOutputOpenRequest } from './TurnOutputs';

// 【補足】このファイルの役割: 別のセッションを右パネルのタブ内に「生きた（live）チャット画面」として
// 埋め込み表示する。`/send` で別セッションへ送ったメッセージがそこで実行される様子を見るためのもの。
// 自前の DaemonSessionProvider（デーモン接続とセッション状態を提供する React コンテキスト）を持ち、
// その中に読み取り専用の ChatPane を描画する。
// 主な呼び出し元: ./ArtifactPanel.tsx（activeTab.kind === 'session'）。
// タブを開く処理は packages/web-shell/client/App.tsx の openSessionPanel()。

interface SessionPanelProps {
  tabId: string;
  sessionId: string;
  workspaceCwd: string;
  title: string;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onError?: (error: unknown, fallback: string) => void;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
}

/**
 * Another session, live, beside this one: where a message sent with `/send`
 * runs. Read-only, but its approvals and questions still show, since nobody
 * else may be watching it.
 *
 * 日本語
 * 別のセッションを、このセッションの横にライブ表示する。`/send` で送ったメッセージが実行される場所。
 * 読み取り専用だが、承認（approval）や質問は表示する。他に誰も見ていない可能性があるため。
 */
export function SessionPanel({
  tabId,
  sessionId,
  workspaceCwd,
  title,
  onRightPanelOpen,
  onArtifactsChange,
  onError,
  onImageIngestionNotice,
}: SessionPanelProps) {
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="session-panel">
      <div className="min-h-0 flex-1">
        <DaemonSessionProvider
          sessionId={sessionId}
          workspaceCwd={workspaceCwd}
          // Its own attachment, apart from the main view and split panes.
          // 日本語: メイン画面や分割ペインとは別の、独自の接続（attachment）として扱う。
          clientId={`session-tab:${tabId}`}
          autoConnect
          historyPageSize={WEB_SHELL_HISTORY_PAGE_SIZE}
          subagentTranscriptMode="summary"
          maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
          suppressOwnUserEcho
        >
          <ChatPane
            title={title}
            workspaceCwd={workspaceCwd}
            embedded
            readOnly
            onError={onError}
            onImageIngestionNotice={onImageIngestionNotice}
            onRightPanelOpen={onRightPanelOpen}
            onPaneArtifactsChange={onArtifactsChange}
          />
        </DaemonSessionProvider>
      </div>
    </div>
  );
}
