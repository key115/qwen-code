import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DaemonSessionProvider,
  useActions,
  useConnection,
  useTranscriptBlocks,
  useTranscriptHistory,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../../constants/sessions';
import type { TurnOutputOpenRequest } from './TurnOutputs';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  isModelSetupCommand,
  isModelCommandSnapshotReady,
  resolveModelManagement,
  type WebShellModelManagementOptions,
} from '../../modelManagement';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../../unavailableModels';
import { ChatPane } from '../ChatPane';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { useSessionCatalogController } from '../../session-catalog/session-catalog-hooks';

// 【補足】このファイルの役割: 「サイドタスク（side task）」タブ。親セッションから派生した子セッションを
// 右パネル内で作成し、通常のチャット画面（ChatPane）として操作できるようにする（`/btw side` や、
// 保留中の質問の「詳細」から開かれる）。
// 構成:
// - SideTaskPanel: sessionId が未確定なら SideTaskCreation（子セッション作成中表示）、確定済みなら
//   DaemonSessionProvider でそのセッションに接続して SideTaskSession を描画する。
// - SideTaskCreation: createSession を 1 回だけ呼び、失敗時は再試行ボタンを出す。
// - SideTaskSession: 初期プロンプトの自動送信、最初のプロンプトからのタブ名・セッション名付けを担う。
// 主な呼び出し元: ./ArtifactPanel.tsx（activeTab.kind === 'side_task'）。タブの生成は
// packages/web-shell/client/App.tsx の createSideTask()、子セッション作成は同 createSideTaskSession()。

// 【補足】主な props:
// - tabId / parentSessionId: タブ ID と親セッション ID（接続の clientId の組み立てにも使う）。
// - sessionId: 子セッション ID。未指定ならこのパネルが createSession で作成し、onCreated で親に通知する。
// - shouldNameFromFirstPrompt / initialPrompt: 最初のプロンプトでタイトルを付けるか / 自動送信するプロンプト。
// - onTitleChange: タブのタイトル更新通知（fromFirstPrompt=true はセッション名の改名まで成功したことを示す）。
interface SideTaskPanelProps {
  tabId: string;
  sessionId?: string;
  parentSessionId: string;
  workspaceCwd?: string;
  title: string;
  shouldNameFromFirstPrompt?: boolean;
  initialPrompt?: string;
  createSession: (
    tabId: string,
    parentSessionId: string,
    title: string,
  ) => Promise<{ sessionId: string; displayName?: string }>;
  onCreated: (tabId: string, sessionId: string) => void;
  onTitleChange: (
    tabId: string,
    title: string,
    fromFirstPrompt?: boolean,
  ) => void;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onError?: (error: unknown, fallback: string) => void;
  sessionWorkflowEnabled?: boolean;
  modelManagement?: WebShellModelManagementOptions;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  /** Policy refused the stored initial prompt; the parent drops it from the tab. （ポリシーにより保存済みの初期プロンプトが拒否された。親はタブからそれを取り除く） */
  onInitialPromptRefused?: (tabId: string) => void;
}

// 【補足】最初のプロンプトからセッション名を付ける（renameSession）処理の最大試行回数。
const FIRST_PROMPT_RENAME_ATTEMPTS = 3;

export function SideTaskPanel({
  tabId,
  sessionId,
  parentSessionId,
  workspaceCwd,
  title,
  shouldNameFromFirstPrompt,
  initialPrompt,
  createSession,
  onCreated,
  onTitleChange,
  onRightPanelOpen,
  onArtifactsChange,
  onError,
  sessionWorkflowEnabled,
  modelManagement,
  unavailableModels,
  mountUnavailableModelTooltip,
  onImageIngestionNotice,
  onInitialPromptRefused,
}: SideTaskPanelProps) {
  // 【補足】子セッションがまだ無ければ作成画面を出す。作成後は親（App.tsx）がタブに sessionId を設定し、
  // 再描画で下の接続済み分岐に切り替わる。clientId は `side-task:<親ID>:<タブID>` で、
  // デーモンが 128 文字超の clientId を拒否するためタブ ID は短く保たれている（App.tsx 側のコメント参照）。
  if (!sessionId) {
    return (
      <SideTaskCreation
        tabId={tabId}
        parentSessionId={parentSessionId}
        title={title}
        createSession={createSession}
        onCreated={onCreated}
        onTitleChange={onTitleChange}
        onError={onError}
      />
    );
  }

  return (
    <DaemonSessionProvider
      sessionId={sessionId}
      workspaceCwd={workspaceCwd}
      clientId={`side-task:${parentSessionId}:${tabId}`}
      autoConnect
      historyPageSize={WEB_SHELL_HISTORY_PAGE_SIZE}
      subagentTranscriptMode="summary"
      maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
      suppressOwnUserEcho
    >
      <SideTaskSession
        tabId={tabId}
        title={title}
        shouldNameFromFirstPrompt={shouldNameFromFirstPrompt}
        initialPrompt={initialPrompt}
        workspaceCwd={workspaceCwd}
        onTitleChange={onTitleChange}
        onRightPanelOpen={onRightPanelOpen}
        onArtifactsChange={onArtifactsChange}
        onError={onError}
        sessionWorkflowEnabled={sessionWorkflowEnabled}
        modelManagement={modelManagement}
        unavailableModels={unavailableModels}
        mountUnavailableModelTooltip={mountUnavailableModelTooltip}
        onImageIngestionNotice={onImageIngestionNotice}
        onInitialPromptRefused={onInitialPromptRefused}
      />
    </DaemonSessionProvider>
  );
}

function SideTaskCreation({
  tabId,
  parentSessionId,
  title,
  createSession,
  onCreated,
  onTitleChange,
  onError,
}: Pick<
  SideTaskPanelProps,
  | 'tabId'
  | 'parentSessionId'
  | 'title'
  | 'createSession'
  | 'onCreated'
  | 'onTitleChange'
  | 'onError'
>) {
  const { t } = useI18n();
  // 【補足】creatingRef: 作成処理の多重実行防止。didAttemptCreateRef: マウント時の自動作成を 1 回に限る
  // （StrictMode の effect 再実行でも二重作成しない）。mountedRef: アンマウント後に state を更新しないための印。
  const creatingRef = useRef(false);
  const didAttemptCreateRef = useRef(false);
  const mountedRef = useRef(true);
  const [creationError, setCreationError] = useState<unknown>();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 【補足】子セッションを作成する。成功したら親へ通知し、サーバーが表示名を返していればタイトルに反映する。
  // 失敗時はエラーを保持して再試行ボタンを表示し、onError で通知する。
  const create = useCallback(async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreationError(undefined);
    try {
      const created = await createSession(tabId, parentSessionId, title);
      onCreated(tabId, created.sessionId);
      if (mountedRef.current && created.displayName) {
        onTitleChange(tabId, created.displayName);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setCreationError(error);
      onError?.(error, t('sideTask.createFailed'));
    } finally {
      creatingRef.current = false;
    }
  }, [
    createSession,
    onCreated,
    onError,
    onTitleChange,
    parentSessionId,
    t,
    tabId,
    title,
  ]);

  useEffect(() => {
    if (didAttemptCreateRef.current) return;
    didAttemptCreateRef.current = true;
    void create();
  }, [create]);

  if (creationError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <span>{t('sideTask.createFailed')}</span>
        <Button type="button" variant="outline" onClick={() => void create()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }

  return (
    <div
      className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"
      role="status"
    >
      <Spinner />
      <span>{t('sideTask.creating')}</span>
    </div>
  );
}

// 【補足】接続済みの子セッションの画面本体。DaemonSessionProvider の内側なので、useConnection() /
// useActions() / useTranscriptBlocks() などのフックでそのセッションの状態と操作を取得できる。
function SideTaskSession({
  tabId,
  title,
  shouldNameFromFirstPrompt,
  initialPrompt,
  workspaceCwd,
  onTitleChange,
  onRightPanelOpen,
  onArtifactsChange,
  onError,
  sessionWorkflowEnabled,
  modelManagement,
  unavailableModels,
  mountUnavailableModelTooltip,
  onImageIngestionNotice,
  onInitialPromptRefused,
}: Omit<
  SideTaskPanelProps,
  'sessionId' | 'parentSessionId' | 'createSession' | 'onCreated'
>) {
  const { t } = useI18n();
  const connection = useConnection();
  const actions = useActions();
  const workspace = useWorkspace();
  const sessionCatalogController = useSessionCatalogController(
    workspace.client,
  );
  const blocks = useTranscriptBlocks();
  const transcriptHistory = useTranscriptHistory();
  // 【補足】セッション一覧（カタログ）を更新するときのワークスペース。接続先とタブのワークスペースが
  // 食い違う場合は誤ったワークスペースのカタログを触らないよう undefined にする。
  const catalogOwnerCwd =
    connection.workspaceCwd &&
    workspaceCwd &&
    connection.workspaceCwd !== workspaceCwd
      ? undefined
      : (connection.workspaceCwd ?? workspaceCwd);
  // 【補足】テキストを含むユーザープロンプトが既にあるか（あれば名前付けは不要）。
  const hasTextualUserPrompt = blocks.some(
    (block) =>
      block.kind === 'user' &&
      (typeof block.text === 'string'
        ? block.text.trim().length > 0
        : !block.images?.length),
  );
  // Media-only prompts (image, file, or resource link) arrive with empty text
  // (see userBlockBoundaryKey in DaemonSessionProvider). They leave the
  // session unnamed, but they are still user interaction: a retained
  // auto-prompt must not fire on top.
  //
  // 日本語
  // メディアだけのプロンプト（画像・ファイル・リソースリンク）は空のテキストで届く
  // （DaemonSessionProvider の userBlockBoundaryKey を参照）。それらはセッションを無名のままにするが、
  // ユーザーの操作であることに変わりはないので、保持していた自動プロンプトをその上に送ってはならない。
  const hasUserInteraction = blocks.some((block) => {
    if (block.kind !== 'user') return false;
    if (
      block.images?.length ||
      block.files?.length ||
      block.resourceLinks?.length
    )
      return true;
    return typeof block.text !== 'string' || block.text.trim().length > 0;
  });
  // 【補足】transcriptSettled: 接続済みで、履歴の読み込み・追いつき・ページングがすべて終わった状態。
  // restoredEmptySession: 履歴を全部読んだうえでユーザー操作が 1 件も無い（＝初期プロンプトを送ってよい）。
  // canNameFromFirstPrompt: まだテキストのプロンプトが無く、名前付け指定があるか履歴確定済みなら、
  // ChatPane で最初に受理されたプロンプトからタイトルを付ける。
  const transcriptSettled =
    connection.status === 'connected' &&
    !connection.loadingTranscript &&
    !connection.catchingUp &&
    !transcriptHistory.loading &&
    !transcriptHistory.hasMore &&
    !transcriptHistory.capacityReached &&
    !transcriptHistory.paginationError;
  const restoredEmptySession = transcriptSettled && !hasUserInteraction;
  const canNameFromFirstPrompt =
    !hasTextualUserPrompt &&
    (shouldNameFromFirstPrompt || (transcriptSettled && !hasTextualUserPrompt));
  // 【補足】セッションの表示名がサーバー側で付いていれば、それをタブのタイトルにする。
  useEffect(() => {
    const displayName = connection.displayName?.trim();
    if (displayName) onTitleChange(tabId, displayName);
  }, [connection.displayName, onTitleChange, tabId]);
  // 【補足】最初のプロンプト本文の先頭 200 文字（Array.from で文字単位に分割し、サロゲートペアを壊さない）
  // をタイトルにする。まずタブだけ即時更新し、その後 renameSession を最大 3 回試行する。
  // 成功したらセッション一覧のキャッシュにも反映、全部失敗したらそのワークスペースの一覧を無効化
  // （再取得させる）してエラー通知する。`void (async () => {...})()` は待たずに非同期処理を起動する書き方。
  const nameFromFirstPrompt = useCallback(
    (text: string) => {
      const nextTitle = Array.from(text.trim()).slice(0, 200).join('');
      if (!nextTitle) return;
      onTitleChange(tabId, nextTitle);
      void (async () => {
        let lastError: unknown;
        for (
          let attempt = 0;
          attempt < FIRST_PROMPT_RENAME_ATTEMPTS;
          attempt++
        ) {
          try {
            await actions.renameSession(nextTitle);
            if (connection.sessionId && catalogOwnerCwd) {
              sessionCatalogController.renamed(
                catalogOwnerCwd,
                connection.sessionId,
                nextTitle,
              );
            }
            onTitleChange(tabId, nextTitle, true);
            return;
          } catch (error) {
            lastError = error;
          }
        }
        if (catalogOwnerCwd) {
          sessionCatalogController.invalidateWorkspace(catalogOwnerCwd);
        }
        onError?.(lastError, t('sideTask.renameFailed'));
      })();
    },
    [
      actions,
      catalogOwnerCwd,
      connection.sessionId,
      onError,
      onTitleChange,
      sessionCatalogController,
      t,
      tabId,
    ],
  );
  // 【補足】initialPromptSentRef: 初期プロンプトを送信済みか（二重送信防止。送信失敗時は false に戻す）。
  // waitingForCommandSnapshot: 初期プロンプトが「モデル設定コマンド」の可能性があり、モデル追加が
  // 許可されていない場合、コマンド一覧（スナップショット）が届くまで送信を保留するかどうか。
  // コマンド一覧が無いとそのプロンプトが禁止コマンドか判定できないため。
  const initialPromptSentRef = useRef(false);
  const waitingForCommandSnapshot = Boolean(
    initialPrompt?.trim() &&
      restoredEmptySession &&
      !initialPromptSentRef.current &&
      !resolveModelManagement(modelManagement).allowAdd &&
      !isModelCommandSnapshotReady(connection.commands) &&
      isModelSetupCommand(initialPrompt),
  );
  // 【補足】保留が 5 秒を超えたら「コマンド読み込みに時間がかかっている」警告を一度出す。
  // 通知関数は ref 経由で参照し、関数が変わってもタイマーを張り直さないようにしている。
  const commandWaitNoticeRef = useRef(onImageIngestionNotice);
  commandWaitNoticeRef.current = onImageIngestionNotice;
  useEffect(() => {
    if (!waitingForCommandSnapshot) return;
    const timer = setTimeout(() => {
      commandWaitNoticeRef.current?.(
        'warning',
        t('sideTask.commandsLoadingTimedOut'),
      );
    }, 5_000);
    return () => clearTimeout(timer);
  }, [waitingForCommandSnapshot, initialPrompt, connection.sessionId, t]);

  // 【補足】初期プロンプトの自動送信。条件: プロンプトがある・空のセッションとして復元済み・未送信・
  // コマンド一覧待ちでない。モデル追加が禁止されていてプロンプトがモデル設定コマンドなら送らずに拒否通知し、
  // 親にタブから初期プロンプトを消させる。送信がデーモンに受理（onAdmitted）されたら、セッション一覧に
  // 反映し、最初のプロンプトから名前を付ける。
  useEffect(() => {
    const prompt = initialPrompt?.trim();
    if (
      !prompt ||
      !restoredEmptySession ||
      initialPromptSentRef.current ||
      waitingForCommandSnapshot
    )
      return;
    initialPromptSentRef.current = true;
    if (
      !resolveModelManagement(modelManagement).allowAdd &&
      isModelSetupCommand(prompt, connection.commands)
    ) {
      onImageIngestionNotice?.('warning', t('settings.models.addDisabled'));
      onInitialPromptRefused?.(tabId);
      return;
    }
    actions
      .sendPrompt(prompt, {
        onAdmitted: () => {
          if (connection.sessionId && catalogOwnerCwd) {
            sessionCatalogController.promptAdmitted(
              catalogOwnerCwd,
              connection.sessionId,
            );
          }
          nameFromFirstPrompt(prompt);
        },
      })
      .catch((error: unknown) => {
        initialPromptSentRef.current = false;
        onError?.(error, t('sideTask.promptFailed'));
      });
  }, [
    actions,
    catalogOwnerCwd,
    connection.commands,
    connection.sessionId,
    initialPrompt,
    modelManagement,
    onImageIngestionNotice,
    onInitialPromptRefused,
    nameFromFirstPrompt,
    onError,
    restoredEmptySession,
    waitingForCommandSnapshot,
    sessionCatalogController,
    t,
    tabId,
  ]);

  if (!connection.sessionId) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }
  return (
    <ChatPane
      title={connection.displayName?.trim() || title}
      workspaceCwd={workspaceCwd}
      onError={onError}
      onImageIngestionNotice={onImageIngestionNotice}
      embedded
      onFirstPromptAdmitted={
        canNameFromFirstPrompt ? nameFromFirstPrompt : undefined
      }
      onRightPanelOpen={onRightPanelOpen}
      onPaneArtifactsChange={onArtifactsChange}
      sessionWorkflowEnabled={sessionWorkflowEnabled}
      modelManagement={modelManagement}
      unavailableModels={unavailableModels}
      mountUnavailableModelTooltip={mountUnavailableModelTooltip}
    />
  );
}
