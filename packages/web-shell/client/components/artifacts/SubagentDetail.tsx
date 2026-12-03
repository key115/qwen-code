import { randomUUID } from '../../utils/random-uuid.js';
import { useWorkspaceFileChanges } from './useWorkspaceFileChanges';
import { useDaemonAvailabilityController } from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DaemonSessionProvider,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { WEB_SHELL_MAX_TRANSCRIPT_BLOCKS } from '../../constants/sessions';
import { useAnimationFrameTranscriptSnapshot } from '../../hooks/useAnimationFrameTranscriptBlocks';
import { useMessagesFromBlocks } from '../../hooks/useMessages';
import { useSessionArtifacts } from '../../hooks/useSessionArtifacts';
import { ReportedArtifactRegistration } from '../ReportedArtifactRegistration';
import { useI18n } from '../../i18n';
import {
  SubagentDetailsProvider,
  type OpenSubagentDetails,
} from '../../subagentDetailsContext';
import { MessageList } from '../MessageList';
import { getAgentDescription } from '../messages/toolFormatting';
import { Badge } from '../ui/badge';
import type { TurnOutputOpenRequest } from './TurnOutputs';
import {
  getArtifactsByTurn,
  getFileChangesByTurn,
} from './turnOutputSelectors';
import { fileChangeOwnerSessionId } from './workspace-file-changes';
import styles from './SubagentDetail.module.css';

// 【補足】このファイルの役割: サブエージェント（親エージェントの Agent ツール呼び出しで起動された子エージェント）
// の実行内容を右パネルで詳しく表示する。親セッションのツール呼び出し ID（rootToolCallId）から
// デーモンにサブエージェントのセッションを問い合わせ（resolveSubagentSession）、そのセッションに
// 別の DaemonSessionProvider で接続してトランスクリプト（会話記録）・状態・トークン数・停止ボタンを表示する。
// 主な呼び出し元: ./ArtifactPanel.tsx（activeTab.kind === 'subagent'）。
// 構成: SubagentDetail（解決・ポーリング・接続）→ SubagentDetailContent（表示本体）。

// 【補足】SubagentResolution はデーモンの resolveSubagentSession() の結果（子セッション ID と状態・計測値）。
// SubagentMetrics は表示用に、ツール出力の実行サマリーと解決結果をまとめた値。

interface SubagentResolution {
  sessionId: string;
  status: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

interface SubagentMetrics {
  status: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

// 【補足】表示用メトリクスを組み立てる。優先順位:
// 所要時間 = ツール出力 rawOutput.executionSummary.totalDurationMs → ツールの終了-開始時刻 → 解決結果の値。
// トークン数 = executionSummary の値 → 解決結果の値。
// rawOutput は型が不明（unknown 相当）なので typeof で 1 段ずつ確認してから読む。
function getSubagentMetrics(
  rootTool: ACPToolCall,
  resolution: SubagentResolution,
): SubagentMetrics {
  const raw =
    typeof rootTool.rawOutput === 'object' && rootTool.rawOutput !== null
      ? (rootTool.rawOutput as Record<string, unknown>)
      : undefined;
  const summary =
    typeof raw?.['executionSummary'] === 'object' &&
    raw['executionSummary'] !== null
      ? (raw['executionSummary'] as Record<string, unknown>)
      : undefined;
  const summaryDuration = summary?.['totalDurationMs'];
  const inputTokens = summary?.['inputTokens'];
  const outputTokens = summary?.['outputTokens'];
  const cachedTokens = summary?.['cachedTokens'];

  return {
    status: resolution.status,
    durationMs:
      typeof summaryDuration === 'number'
        ? summaryDuration
        : rootTool.endTime && rootTool.startTime
          ? Math.max(0, rootTool.endTime - rootTool.startTime)
          : resolution.durationMs,
    inputTokens:
      typeof inputTokens === 'number' ? inputTokens : resolution.inputTokens,
    outputTokens:
      typeof outputTokens === 'number' ? outputTokens : resolution.outputTokens,
    cachedTokens:
      typeof cachedTokens === 'number' ? cachedTokens : resolution.cachedTokens,
  };
}

// 【補足】詳細ビュー用の接続 clientId を毎回ランダムに作る（再試行時は新しい ID で別接続にする）。
function createDetailClientId(): string {
  return `subagent-detail:${randomUUID()}`;
}

// 【補足】メッセージ一覧から、指定 callId のツール呼び出し（サブエージェントの起点）を探す。
// 親セッションの最新状態（ツールの終了時刻・出力など）を反映するために使う。テストからも使われる公開関数。
export function findSubagentRootTool(
  messages: readonly Message[],
  rootToolCallId: string,
): ACPToolCall | undefined {
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    const tool = message.tools.find(
      (candidate) => candidate.callId === rootToolCallId,
    );
    if (tool) return tool;
  }
  return undefined;
}

// 【補足】状態文字列を表示ラベルに変換する。'success'/'canceled' のような表記揺れも吸収し、
// 未知の値は「実行中」扱いにする。`ReturnType<typeof useI18n>['t']` は useI18n() の戻り値の t の型。
function statusLabel(status: string, t: ReturnType<typeof useI18n>['t']) {
  switch (status) {
    case 'completed':
    case 'success':
      return t('subagent.completed');
    case 'failed':
    case 'error':
      return t('subagent.failed');
    case 'cancelled':
    case 'canceled':
      return t('subagent.cancelled');
    case 'paused':
      return t('subagent.paused');
    default:
      return t('subagent.running');
  }
}

// 【補足】サブエージェントのセッションに接続済みの DaemonSessionProvider の内側で描画される表示本体。
// トランスクリプトのブロックをアニメーションフレーム単位でまとめて取得し（高頻度更新の描画負荷を抑える）、
// メッセージ一覧に変換して MessageList で表示する。ターンごとの成果物・ファイル変更も集計する。
function SubagentDetailContent({
  rootTool,
  resolution,
  onStop,
  onRightPanelOpen,
  onArtifactsChange,
  onOpenSubagent,
  onError,
}: {
  rootTool: ACPToolCall;
  resolution: SubagentResolution;
  onStop?: () => Promise<{ cancelled: boolean }>;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onOpenSubagent?: OpenSubagentDetails;
  onError?: (error: unknown, fallback: string) => void;
}) {
  const { t } = useI18n();
  const connection = useConnection();
  const { blocks, blockChangeSummary } = useAnimationFrameTranscriptSnapshot();
  const messages = useMessagesFromBlocks(t, blocks, blockChangeSummary);
  const { artifacts, hydrated, refresh } = useSessionArtifacts();
  const artifactsByTurn = useMemo(
    () =>
      getArtifactsByTurn(messages, artifacts, connection.workspaceCwd || ''),
    [artifacts, connection.workspaceCwd, messages],
  );
  // 【補足】ターンごとのファイル変更を集計する。引数の意味:
  // 1. 基準ディレクトリ: ワークスペースの cwd。プロジェクトに属さないセッションでは出力先ディレクトリを使う。
  // 2. 所有セッション ID: fileChangeOwnerSessionId() で変換した ID（変更の帰属先の判定用）。
  // 3. gitCwd: ワークスペースがあれば undefined（セッション状態から実行ディレクトリを問い合わせる）、
  //    無ければ null（git ignore 判定をせず、ディレクトリ内かどうかの判定だけで絞り込む）。
  const fileChangesByTurn = useWorkspaceFileChanges(
    messages,
    artifactsByTurn,
    connection.workspaceCwd ||
      connection.standaloneSession?.projectlessOutputDirectory ||
      '',
    connection.sessionId
      ? fileChangeOwnerSessionId(connection.sessionId)
      : undefined,
    connection.workspaceCwd ? undefined : null,
  );
  const description = getAgentDescription(rootTool);
  const metrics = useMemo(
    () => getSubagentMetrics(rootTool, resolution),
    [resolution, rootTool],
  );
  const isRunning =
    metrics.status === 'running' || metrics.status === 'in_progress';
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');

  // 【補足】このサブエージェントのセッションの成果物を親（パネル側）へ通知し、アンマウント時は空にする。
  useEffect(() => {
    const sessionId = connection.sessionId;
    if (!sessionId) return;
    onArtifactsChange?.(sessionId, artifacts);
    return () => {
      onArtifactsChange?.(sessionId, []);
    };
  }, [artifacts, connection.sessionId, onArtifactsChange]);

  // 【補足】右パネルでレビュー（差分）を開くとき、フィルター前のターンの全変更（unfilteredChanges）を
  // 添え、どのセッション由来か（sourceSessionId）も付けて親へ渡す。最新の messages 等は ref 経由で読み、
  // コールバックを毎回作り直さないようにしている。
  const reviewSourceRef = useRef({ messages, artifactsByTurn });
  reviewSourceRef.current = { messages, artifactsByTurn };
  const handleRightPanelOpen = useCallback(
    (request: TurnOutputOpenRequest) => {
      const source = reviewSourceRef.current;
      onRightPanelOpen?.({
        ...request,
        ...(request.kind === 'review'
          ? {
              unfilteredChanges:
                getFileChangesByTurn(
                  source.messages,
                  source.artifactsByTurn,
                  connection.workspaceCwd ||
                    connection.standaloneSession?.projectlessOutputDirectory ||
                    '',
                ).get(request.turnId) ?? request.changes,
            }
          : {}),
        sourceSessionId: connection.sessionId,
      });
    },
    [
      connection.sessionId,
      connection.workspaceCwd,
      connection.standaloneSession?.projectlessOutputDirectory,
      onRightPanelOpen,
    ],
  );

  // 【補足】実行が終わったら「停止中」表示と停止エラーをリセットする。
  useEffect(() => {
    if (isRunning) return;
    setStopping(false);
    setStopError('');
  }, [isRunning]);

  // 【補足】停止ボタン。キャンセルが受け付けられた場合は、実行状態が終了に変わるまで「停止中」のまま待つ
  // （上の effect が解除する）。受け付けられなければ即座に戻し、例外時はエラーを表示する。
  const handleStop = async () => {
    if (stopping || !onStop) return;
    setStopping(true);
    setStopError('');
    try {
      const result = await onStop();
      if (!result.cancelled) {
        setStopping(false);
      }
    } catch {
      setStopping(false);
      setStopError(t('tasks.cancelFailed'));
    }
  };

  const transcript = (
    <MessageList
      messages={messages}
      pendingApproval={null}
      loadingTranscript={connection.loadingTranscript}
      catchingUp={connection.catchingUp}
      isResponding={isRunning}
      activeTurnStartedAt={isRunning ? rootTool.startTime : undefined}
      workspaceCwd={connection.workspaceCwd || ''}
      hideSessionTimeline
      firstTurnMetrics={metrics}
      includeSubagentToolUsageInMetrics={false}
      turnFileChanges={fileChangesByTurn}
      sourceSessionId={connection.sessionId}
      turnArtifacts={artifactsByTurn}
      onTurnOutputOpen={handleRightPanelOpen}
      onError={onError}
    />
  );

  // （下の JSX コメントの訳）この詳細ビューは、サブエージェントのセッション用に独自の
  // DaemonSessionProvider の下で動く。App 側の登録用マウントはメインセッションしか対象にしないため、
  // このセッションが報告した成果物はここで登録する。
  return (
    <div className={styles.detail}>
      {/* The detail view runs under its own DaemonSessionProvider for the
          subagent session; App's registration mount only covers the main
          session, so register this session's reported artifacts here. */}
      <ReportedArtifactRegistration
        registered={artifacts}
        hydrated={hydrated}
        refresh={refresh}
      />
      <div className={styles.overview}>
        <div className={styles.descriptionRow}>
          {description && (
            <div className={styles.description}>{description}</div>
          )}
          <div className={styles.statusActions}>
            <Badge
              variant="outline"
              className={styles.statusTag}
              data-status={metrics.status}
            >
              {statusLabel(metrics.status, t)}
            </Badge>
            {isRunning && onStop && (
              <button
                type="button"
                className={styles.stopButton}
                disabled={stopping}
                onClick={() => void handleStop()}
              >
                {stopping ? t('common.loading') : t('tasks.action.stop')}
              </button>
            )}
          </div>
        </div>
        {stopError && <div className={styles.stopError}>{stopError}</div>}
      </div>
      <div className={styles.transcript}>
        {onOpenSubagent ? (
          <SubagentDetailsProvider onOpen={onOpenSubagent}>
            {transcript}
          </SubagentDetailsProvider>
        ) : (
          transcript
        )}
      </div>
    </div>
  );
}

// 【補足】公開コンポーネント。props:
// - sessionId: 親セッション ID、rootToolCallId: サブエージェントを起動したツール呼び出し ID。
// - initialRootTool: タブを開いた時点のツール呼び出し情報（親のトランスクリプトに見つからない場合の代替）。
// - onOpenSubagent: さらに入れ子のサブエージェントを開くためのコールバック。
export function SubagentDetail({
  sessionId,
  rootToolCallId,
  initialRootTool,
  workspaceCwd,
  onRightPanelOpen,
  onArtifactsChange,
  onOpenSubagent,
  onError,
}: {
  sessionId: string;
  rootToolCallId: string;
  initialRootTool: ACPToolCall;
  workspaceCwd?: string;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onOpenSubagent?: (
    tool: ACPToolCall,
    sessionId: string,
    workspaceCwd?: string,
  ) => void;
  onError?: (error: unknown, fallback: string) => void;
}) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const parentConnection = useConnection();
  const { blocks: parentBlocks, blockChangeSummary: parentBlockChangeSummary } =
    useAnimationFrameTranscriptSnapshot();
  const parentMessages = useMessagesFromBlocks(
    t,
    parentBlocks,
    parentBlockChangeSummary,
  );
  // 【補足】今表示中の親セッションと同じなら、親のトランスクリプトから最新のツール情報を取る。
  const rootTool =
    (parentConnection.sessionId === sessionId
      ? findSubagentRootTool(parentMessages, rootToolCallId)
      : undefined) ?? initialRootTool;
  // 【補足】instance.key を増やすと解決処理と DaemonSessionProvider が作り直される（再試行用）。
  // availability はデーモンの利用可否（接続できるか）を購読するためのコントローラー。
  const [instance, setInstance] = useState(() => ({
    key: 0,
    clientId: createDetailClientId(),
  }));
  const availability = useDaemonAvailabilityController();
  const [resolution, setResolution] = useState<SubagentResolution>();
  const [loadError, setLoadError] = useState(false);

  // 【補足】サブエージェントのセッション解決とポーリングの effect。
  // - 成功: 結果を保存。まだ実行中（running）なら 3 秒後に再取得し、状態・計測値を更新し続ける。
  // - 失敗: デーモン停止中なら何もしない（復帰時に再取得）。それ以外は 3 秒間隔で最大 3 回再試行し、
  //   一度も成功していなければ読み込みエラー表示、成功済みで実行中なら 30 秒間隔で再試行を続ける。
  // - デーモンが利用可能に戻ったら、未解決か実行中のときに即時再取得する。取得中なら完了後に再実行する
  //   （refreshOnRecovery）。inFlight は同時に 1 つしか要求しないためのフラグ。
  useEffect(() => {
    let cancelled = false;
    let hasResolved = false;
    let retryCount = 0;
    let lastResolvedRunning = false;
    let inFlight = false;
    let refreshOnRecovery = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    setResolution(undefined);
    setLoadError(false);
    const refresh = async () => {
      if (
        inFlight ||
        (availability && availability.getSnapshot() !== 'available')
      )
        return;
      inFlight = true;
      try {
        const resolved = await workspace.client.resolveSubagentSession(
          sessionId,
          rootToolCallId,
        );
        if (cancelled) return;
        hasResolved = true;
        retryCount = 0;
        lastResolvedRunning = resolved.status === 'running';
        setResolution(resolved);
        setLoadError(false);
        if (
          resolved.status === 'running' &&
          (!availability || availability.getSnapshot() === 'available')
        ) {
          refreshTimer = setTimeout(() => void refresh(), 3_000);
        }
      } catch (error) {
        if (
          cancelled ||
          isDaemonUnavailableError(error) ||
          (availability && availability.getSnapshot() !== 'available')
        )
          return;
        if (retryCount < 3) {
          retryCount += 1;
          refreshTimer = setTimeout(() => void refresh(), 3_000);
        } else if (!hasResolved) {
          setLoadError(true);
        } else if (lastResolvedRunning) {
          refreshTimer = setTimeout(() => void refresh(), 30_000);
        }
      } finally {
        inFlight = false;
        if (
          refreshOnRecovery &&
          !cancelled &&
          (!availability || availability.getSnapshot() === 'available')
        ) {
          refreshOnRecovery = false;
          if (refreshTimer) clearTimeout(refreshTimer);
          void refresh();
        }
      }
    };
    let wasAvailable = availability?.getSnapshot() === 'available';
    const unsubscribeAvailability = availability?.subscribe(() => {
      const available = availability.getSnapshot() === 'available';
      if (available === wasAvailable) return;
      wasAvailable = available;
      if (refreshTimer) clearTimeout(refreshTimer);
      if (available && (!hasResolved || lastResolvedRunning)) {
        if (inFlight) refreshOnRecovery = true;
        else void refresh();
      }
    });
    void refresh();
    return () => {
      cancelled = true;
      unsubscribeAvailability?.();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [availability, instance.key, rootToolCallId, sessionId, workspace.client]);

  // 【補足】読み込み失敗時は再試行ボタンを出す。押すと instance.key が増え、上の effect の依存配列が
  // 変わるので、解決処理とポーリングが最初からやり直しになる（clientId も新しく発行する）。
  if (loadError) {
    return (
      <div className={styles.state}>
        <div>{t('subagent.detailsLoadFailed')}</div>
        <button
          type="button"
          className={styles.retry}
          onClick={() =>
            setInstance((current) => ({
              key: current.key + 1,
              clientId: createDetailClientId(),
            }))
          }
        >
          {t('common.retry')}
        </button>
      </div>
    );
  }
  if (!resolution) {
    return <div className={styles.state}>{t('subagent.detailsLoading')}</div>;
  }

  // 【補足】解決したサブエージェントのセッションに接続する。subagentTranscriptMode="full" で
  // サブエージェント内部のやり取りも省略せず受け取る。workflowRunId を持つ（ワークフローから起動された）
  // サブエージェントは個別に停止させないため、停止ボタン（onStop）を渡さない。
  return (
    <DaemonSessionProvider
      key={`${instance.key}:${resolution.sessionId}`}
      sessionId={resolution.sessionId}
      workspaceCwd={workspaceCwd}
      clientId={instance.clientId}
      maxQueued={256}
      maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
      subagentTranscriptMode="full"
      suppressOwnUserEcho
    >
      <SubagentDetailContent
        rootTool={rootTool}
        resolution={resolution}
        onRightPanelOpen={onRightPanelOpen}
        onArtifactsChange={onArtifactsChange}
        onOpenSubagent={
          onOpenSubagent
            ? (tool, parentSessionId) =>
                onOpenSubagent(tool, parentSessionId ?? sessionId, workspaceCwd)
            : undefined
        }
        onError={onError}
        onStop={
          initialRootTool.rawOutput &&
          typeof initialRootTool.rawOutput === 'object' &&
          'workflowRunId' in initialRootTool.rawOutput
            ? undefined
            : () =>
                workspace.client.cancelSubagentSession(
                  sessionId,
                  rootToolCallId,
                )
        }
      />
    </DaemonSessionProvider>
  );
}
