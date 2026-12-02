/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agents ページの表示部分（プレゼンテーション層）。3 つのビューを切り替えて表示する:
//   - agents:  ワークスペースのエージェント（ロスター）カード一覧。メンション・設定変更・共有・一時停止・引退。
//   - squads:  スクワッド（エージェントのチーム）一覧。./squads-section.tsx に委譲。
//   - runtime: エージェントが実行されるランタイム（このコンピューター / 参加した他のコンピューター）一覧。
// データ取得や書き込みは行わず、すべて props のコールバック経由で ./agents-route.tsx（AgentsRoute）に任せる。
// ランタイムの追加・置き換えは ./add-runtime-dialog.tsx、エージェント共有（A2A）は ./share-agent-dialog.tsx のダイアログを使う。
// 【補足】ファイル名の「Threads」は、以前のスレッド機能時代の名残（中身は現在 Agents ページ）。【推測】
import { useI18n } from '../../i18n';
import {
  AddRuntimeDialog,
  type ConnectExistingInput,
  type JoinCoordinatorInput,
  type JoinToken,
  type RuntimeJoinOutcome,
} from './add-runtime-dialog';
import {
  ShareAgentDialog,
  type AgentShare,
  type AgentShareSummary,
} from './share-agent-dialog';
import { useState, type FormEvent } from 'react';
import {
  LoaderCircle,
  MoreHorizontalIcon,
  PlusIcon,
  ServerIcon,
} from 'lucide-react';

import { AuthorAvatar } from '../messages/AuthorAvatar';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardDescription, CardTitle } from '../ui/card';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '../ui/empty';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  programLabel,
  runtimePrograms,
  type AgentProgramView,
} from './agents-view-logic';
import {
  SquadsEmpty,
  SquadsSection,
  type SquadsSectionProps,
} from './squads-section';
import styles from './ThreadsPage.module.css';

/**
 * A change to one agent's configuration. Absent leaves a field alone; `null`
 * clears the override and returns the agent to what its definition says.
 *
 * 日本語
 * 1 つのエージェントの設定変更（差分）。フィールドが無ければその項目は変更しない。`null` は上書き設定を
 * 消して、エージェント定義に書かれた値へ戻す。
 * 【補足】「undefined（変更なし）」と「null（クリア）」を区別する、PATCH リクエスト向けの典型的な型設計。
 * execution は判別可能ユニオン: mode 'local'（このコンピューターで実行）/ 'managed-host'（指定ランタイムで実行）。
 */
export interface AgentConfigPatch {
  description?: string | null;
  color?: string | null;
  model?: string | null;
  instructions?: string | null;
  agentType?: string | null;
  maxConcurrentRuns?: number | null;
  execution?:
    | {
        mode: 'local';
        /** Program on this computer; Qwen Code when absent. （このコンピューター上で使うプログラム。未指定なら Qwen Code） */
        provider?: AgentProgramView;
      }
    | {
        mode: 'managed-host';
        hostIds: string[];
        provider?: AgentProgramView;
      };
}

// 【補足】ThreadsPage の props。オプショナルなコールバックは「未指定ならその UI（ボタン・メニュー項目）を出さない」
// という意味を持つ（古いデーモンで API が無い場合など）。
export interface ThreadsPageProps {
  onConnectRemoteHost?: (
    input: ConnectExistingInput,
  ) => Promise<RuntimeJoinOutcome>;
  /** Joins this daemon to another coordinator as one of its runtimes. （このデーモンを、別のコーディネーターのランタイムの 1 つとして参加させる） */
  onJoinCoordinator?: (
    input: JoinCoordinatorInput,
  ) => Promise<RuntimeJoinOutcome>;
  agents: readonly WorkspaceAgentSummaryView[];
  runtimes?: readonly WorkspaceAgentRuntimeView[];
  view: AgentWorkspaceView;
  onViewChange: (view: AgentWorkspaceView) => void;
  /**
   * Puts `@name ` into the chat composer. Absent hides the agent card's
   * mention button.
   *
   * 日本語
   * チャット入力欄に `@name ` を入れる。未指定ならエージェントカードのメンションボタンを隠す。
   */
  onMentionAgent?: (name: string) => void;
  onDeleteAgent: (agentId: string) => void;
  onSetAgentEnabled: (agentId: string, enabled: boolean) => void;
  onUpdateAgent?: (agentId: string, patch: AgentConfigPatch) => void;
  onOpenAgentBuilder?: (hostId?: string) => void;
  onOpenDefinitions?: () => void;
  /** Issues a single-use join token for the Add runtime dialog. （「ランタイムを追加」ダイアログ用に、1 回限りの参加トークンを発行する） */
  onCreateJoinToken?: (supersedesHostId?: string) => Promise<JoinToken>;
  onRemoveRuntime?: (hostId: string) => void;
  hostServerUrl?: string;
  /** A2A shares of one agent; absent hides Share. （1 つのエージェントの A2A（Agent-to-Agent）共有。未指定なら「共有」を隠す） */
  shares?: {
    create: (agentId: string) => Promise<AgentShare>;
    list: (agentId: string) => Promise<AgentShareSummary[]>;
    revoke: (agentId: string, callerId: string) => Promise<unknown>;
  };
  /**
   * The workspace's squads and their actions. Absent (a daemon without squad
   * routes, or not loaded yet) shows the Squads view empty, with no New squad.
   *
   * 日本語
   * ワークスペースのスクワッドとその操作。未指定（スクワッドのルートを持たないデーモン、または未読み込み）の場合、
   * スクワッド画面は空で表示され、「新規スクワッド」ボタンも出ない。
   * 【補足】`Pick<T, K>` は型 T からプロパティ K だけを抜き出すユーティリティ型。
   */
  squads?: Pick<
    SquadsSectionProps,
    'squads' | 'onCreate' | 'onUpdate' | 'onRetire'
  >;
  pending?: boolean;
  /** A join or remote connect from a runtime dialog is in flight. （ランタイムダイアログからの参加またはリモート接続が進行中） */
  connecting?: boolean;
}

// 【補足】ロスターに表示する 1 エージェント分の情報（デーモンの listAgents 応答をそのまま使う）。
export interface WorkspaceAgentSummaryView {
  id: string;
  name: string;
  description?: string;
  color?: string;
  /** Definition supplying the persona. Absent uses the workspace default. （ペルソナを提供するエージェント定義。未指定ならワークスペースの既定） */
  agentType?: string;
  model?: string;
  /** What this identity is told on top of its definition's prompt. （定義のプロンプトに加えて、このエージェントに与える追加指示） */
  instructions?: string;
  maxConcurrentRuns?: number;
  execution?: AgentConfigPatch['execution'];
  enabled: boolean;
  status: 'offline' | 'idle' | 'working' | 'error';
  /** Absent from a daemon older than runtimes; that agent runs here. （ランタイム機能より古いデーモンでは無い。その場合エージェントはこのコンピューターで実行される） */
  runtime?: WorkspaceAgentRuntimeView;
  /** Set once the identity is retired: it keeps its posts and takes no work. （引退したときに設定される: 過去の投稿は残るが、新しい仕事は受けない） */
  retiredAt?: number;
  /** Queued session-agent runs waiting for this agent. （このエージェントを待っているキュー内のセッションエージェント実行数） */
  waiting: number;
}

// 【補足】ランタイム（エージェントの実行場所）1 件分の情報。各種カウントはデーモンが報告した場合のみ存在する。
export interface WorkspaceAgentRuntimeView {
  id: string;
  kind: 'local' | 'external';
  label: string;
  provider: string;
  /**
   * Program ids (`qwen` | `claude` | `codex`) the runtime reported it can run,
   * the local daemon included (from its program probe). None means Qwen Code.
   *
   * 日本語
   * ランタイムが実行可能と報告したプログラム ID（`qwen` | `claude` | `codex`）。ローカルデーモンも含む
   * （プログラムの検出結果から）。無ければ Qwen Code のみ。
   */
  programs?: readonly string[];
  status: 'online' | 'offline';
  workspaceId?: string;
  workspaceCwd?: string;
  lastSeenAt?: number;
  agentCount?: number;
  sessionCount?: number;
  runningTaskCount?: number;
  queuedTaskCount?: number;
}

// 【補足】ページ内で切り替えるビューの種類。
export type AgentWorkspaceView = 'agents' | 'squads' | 'runtime';

// 【補足】新規エージェント作成時の入力。./threads-api.ts の createAgent() の引数型として使われる。
export interface NewWorkspaceAgent {
  name: string;
  description?: string;
  agentType?: string;
  model?: string;
  instructions?: string;
  maxConcurrentRuns?: number;
  execution?: AgentConfigPatch['execution'];
}

// 【補足】翻訳キー（collab.agentStatus.*）を持つ既知のステータス。未知の値はそのまま表示する。
const AGENT_STATUSES = new Set([
  'online',
  'idle',
  'working',
  'offline',
  'error',
]);

/**
 * The Agents page: the workspace's agent roster, its squads, and the runtimes
 * agents run on.
 * Agents are addressed by @-mention in a chat session; this page only manages
 * who they are and where they run.
 *
 * 日本語
 * Agents ページ: ワークスペースのエージェントロスター、そのスクワッド、エージェントが実行されるランタイム。
 * エージェントはチャットセッションで @メンションによって呼び出す。このページは「誰か」と「どこで実行するか」の管理だけを行う。
 */
export function ThreadsPage({
  agents,
  runtimes,
  view,
  onViewChange,
  onMentionAgent,
  onDeleteAgent,
  onSetAgentEnabled,
  onUpdateAgent,
  onOpenAgentBuilder,
  onOpenDefinitions,
  onCreateJoinToken,
  onRemoveRuntime,
  onConnectRemoteHost,
  onJoinCoordinator,
  hostServerUrl,
  shares,
  squads,
  pending,
  connecting = false,
}: ThreadsPageProps) {
  const runtimeEntries = runtimes ?? [];
  // 【補足】ローカル UI 状態:
  // - configuring: 設定フォームを開いているエージェント ID と、フォーム上で選択中の実行ランタイム ID 一覧。
  // - addingRuntime / replacingRuntime: ランタイム追加ダイアログの開閉と、置き換え対象。
  // - sharing: 共有ダイアログの対象エージェント。creatingSquad: 新規スクワッドフォームの表示。
  const [configuring, setConfiguring] = useState<{
    id: string;
    hostIds: string[];
  }>();
  const { t } = useI18n();
  const [addingRuntime, setAddingRuntime] = useState(false);
  const [replacingRuntime, setReplacingRuntime] =
    useState<WorkspaceAgentRuntimeView>();
  const [sharing, setSharing] = useState<{ id: string; name: string }>();
  const [creatingSquad, setCreatingSquad] = useState(false);
  const statusLabel = (status: string) =>
    AGENT_STATUSES.has(status) ? t(`collab.agentStatus.${status}`) : status;
  const hostLabel = (entry?: WorkspaceAgentRuntimeView) =>
    !entry || entry.kind === 'local'
      ? t('collab.agent.thisComputer')
      : entry.label;
  // "Program · Runtime": what the agent runs as, then where.
  // 「プログラム · ランタイム」: エージェントが何として動くか、次にどこで動くか。
  const agentPlace = (agent: WorkspaceAgentSummaryView) =>
    `${programLabel(agent.execution?.provider)} · ${hostLabel(agent.runtime)}`;

  // 【補足】設定フォームの送信処理（エージェント ID を受け取り、submit ハンドラーを返すカリー化関数）。
  // 1. FormData からフォームの値を読み、空欄は null（=上書きをクリア）に変換する。
  // 2. チェックされた実行ランタイム（executionHostId）が現在の設定と異なる場合だけ execution を送る。
  //    ランタイムを選べば 'managed-host'、何も選ばなければ 'local'。
  // 3. 現在のプログラム（provider）は、移動先が対応している場合に限り引き継ぐ。
  const submitConfig =
    (agentId: string) => (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!onUpdateAgent) return;
      const data = new FormData(event.currentTarget);
      const field = (name: string): string | null => {
        const value = String(data.get(name) ?? '').trim();
        // A field emptied on purpose clears the override rather than being
        // ignored, which is the difference between "no opinion" and "back to
        // the definition".
        // わざと空にした欄は無視せず上書きをクリアする。これが「特に指定なし」と「定義の値に戻す」の違いになる。
        return value === '' ? null : value;
      };
      const runs = String(data.get('maxConcurrentRuns') ?? '').trim();
      const hostIds = data
        .getAll('executionHostId')
        .map((value) => String(value));
      const current = agents.find((agent) => agent.id === agentId);
      const currentHostIds =
        current?.execution?.mode === 'managed-host'
          ? current.execution.hostIds
          : [];
      const placementChanged =
        hostIds.length !== currentHostIds.length ||
        hostIds.some((hostId) => !currentHostIds.includes(hostId));
      // Moving an agent keeps the program it is bound to, wherever the new
      // place offers it.
      // エージェントを移動しても、移動先がそのプログラムを提供していれば、紐づいたプログラムを維持する。
      const currentProgram = current?.execution?.provider;
      const localRuntime = runtimeEntries.find(
        (entry) => entry.kind === 'local',
      );
      onUpdateAgent(agentId, {
        description: field('description'),
        model: field('model'),
        agentType: field('agentType'),
        instructions: field('instructions'),
        maxConcurrentRuns: runs === '' ? null : Number(runs),
        ...(placementChanged
          ? {
              execution:
                hostIds.length > 0
                  ? ({
                      mode: 'managed-host',
                      hostIds,
                      ...(currentProgram ? { provider: currentProgram } : {}),
                    } as const)
                  : ({
                      mode: 'local',
                      ...(currentProgram &&
                      localRuntime &&
                      runtimePrograms(localRuntime).includes(currentProgram)
                        ? { provider: currentProgram }
                        : {}),
                    } as const),
            }
          : {}),
      });
      setConfiguring(undefined);
    };

  // 【補足】ビュー切り替え時は、開いている設定フォームと新規スクワッドフォームを閉じる。
  const openView = (next: AgentWorkspaceView) => {
    onViewChange(next);
    setConfiguring(undefined);
    setCreatingSquad(false);
  };

  // Shared by the add and replace dialogs. Creating an agent leaves this
  // page, so it waits while a join or remote connect runs: the dialog that
  // sent it would be unmounted, and its result lost.
  // 追加ダイアログと置き換えダイアログで共有する props。エージェント作成はこのページを離れるので、
  // 参加やリモート接続の実行中は待たせる（onCreateAgentOn を渡さない）: そうしないと、それを送った
  // ダイアログがアンマウントされ、結果が失われてしまう。
  // 【補足】onCreateJoinToken が無い（古いデーモン）場合は undefined となり、ダイアログ自体を描画しない。
  const runtimeDialogProps = onCreateJoinToken
    ? {
        serverUrl: hostServerUrl ?? '',
        runtimes: runtimeEntries,
        onCreateJoinToken,
        ...(onConnectRemoteHost
          ? { onConnectExisting: onConnectRemoteHost }
          : {}),
        ...(onJoinCoordinator ? { onJoinCoordinator } : {}),
        ...(onOpenAgentBuilder && !connecting
          ? {
              onCreateAgentOn: (runtimeId: string) => {
                setAddingRuntime(false);
                onOpenAgentBuilder(runtimeId);
              },
            }
          : {}),
      }
    : undefined;

  // Laid out as the role templates view it swaps with: title and actions,
  // the view switch where that page has its filter, then the list.
  // 入れ替わりで表示されるロールテンプレート画面と同じレイアウト: タイトルと操作ボタン、
  // そのページでフィルターがある位置にビュー切り替え、その後に一覧。
  // 以下は JSX 内の既存コメントの訳:
  // - 「Why the page's actions are disabled…」: ページの操作が無効になっている理由を、無効な間ずっと表示する:
  //   参加には 1 分半、リモート接続には 2 分かかることがある。
  // - 「One instance for adding…」: 追加用のダイアログは 1 インスタンスにし、途中の置き換えダイアログによって
  //   再マウントされないようにする: 送信した参加とその結果がそのインスタンスに残るように。
  // 【補足】置き換えダイアログは key に対象ランタイム ID を使い、対象が変わるたびに状態をリセットする。
  // 引退（削除）とランタイム削除は window.confirm で確認してから実行する。
  // 実行中・待機ありのエージェントは引退できない（メニュー項目を disabled）。
  return (
    <div className="flex w-full flex-col gap-6">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-balance">
            {t('agents.title')}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(`collab.tabs.${view}Hint`)}
          </p>
          {/* Why the page's actions are disabled, for as long as they are:
              a join can take a minute and a half, a remote connect two. */}
          {connecting ? (
            <p
              role="status"
              className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground"
            >
              <LoaderCircle
                aria-hidden="true"
                className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
              />
              {t('collab.runtime.connectingHint')}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 gap-2">
          {view === 'agents' && onOpenDefinitions ? (
            <Button
              variant="outline"
              disabled={connecting}
              onClick={onOpenDefinitions}
            >
              {t('collab.agent.roles')}
            </Button>
          ) : null}
          {view === 'agents' && onOpenAgentBuilder ? (
            <Button disabled={connecting} onClick={() => onOpenAgentBuilder()}>
              <PlusIcon data-icon="inline-start" />
              {t('collab.agent.new')}
            </Button>
          ) : null}
          {view === 'squads' && squads ? (
            <Button disabled={pending} onClick={() => setCreatingSquad(true)}>
              <PlusIcon data-icon="inline-start" />
              {t('collab.squad.new')}
            </Button>
          ) : null}
          {view === 'runtime' && onCreateJoinToken ? (
            <Button
              variant="outline"
              disabled={pending}
              onClick={() => {
                setReplacingRuntime(undefined);
                setAddingRuntime(true);
              }}
            >
              <PlusIcon data-icon="inline-start" />
              {t('collab.runtime.addTitle')}
            </Button>
          ) : null}
        </div>
      </div>
      <ToggleGroup
        type="single"
        value={view}
        onValueChange={(value) => {
          if (value) openView(value as AgentWorkspaceView);
        }}
        variant="outline"
        size="sm"
        aria-label={t('agents.title')}
      >
        {(['agents', 'squads', 'runtime'] as const).map((item) => (
          <ToggleGroupItem key={item} value={item}>
            {t(`collab.tabs.${item}`)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <div className="contents">
        <section className={styles.roster} hidden={view !== 'agents'}>
          {agents.length === 0 ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PlusIcon />
                </EmptyMedia>
                <EmptyTitle>{t('collab.agent.empty')}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            agents.map((agent) => (
              <Card
                key={agent.id}
                size="sm"
                className={
                  agent.enabled && !agent.retiredAt
                    ? styles.agentCard
                    : `${styles.agentCard} ${styles.agentRowDisabled}`
                }
              >
                <div className={styles.agentRow}>
                  <AuthorAvatar
                    name={agent.name}
                    color={agent.color}
                    size="md"
                  />
                  <div className={styles.agentMain}>
                    <div className={styles.agentTitleLine}>
                      <CardTitle className="min-w-0 truncate">
                        {agent.name}
                      </CardTitle>
                      <Badge
                        variant="secondary"
                        className={styles.statusBadge}
                        data-status={
                          agent.retiredAt || !agent.enabled
                            ? 'off'
                            : agent.status
                        }
                      >
                        {agent.retiredAt
                          ? t('collab.agentStatus.retired')
                          : !agent.enabled
                            ? t('collab.agentStatus.paused')
                            : statusLabel(agent.status)}
                      </Badge>
                      {agent.waiting ? (
                        <Badge variant="outline" className="text-[10px]">
                          {t('collab.agent.waiting', { count: agent.waiting })}
                        </Badge>
                      ) : null}
                    </div>
                    <CardDescription className="truncate text-xs">
                      {agent.description || '—'}
                    </CardDescription>
                    <span className="truncate text-xs text-muted-foreground">
                      {agentPlace(agent)}
                    </span>
                  </div>
                  {agent.retiredAt ? null : (
                    <div className={styles.agentActions}>
                      {onMentionAgent ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!agent.enabled || pending || connecting}
                          onClick={() => onMentionAgent(agent.name)}
                        >
                          {t('collab.agent.mentionIt')}
                        </Button>
                      ) : null}
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t('collab.agent.more', {
                              name: agent.name,
                            })}
                          >
                            <MoreHorizontalIcon aria-hidden="true" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="min-w-40">
                          {onUpdateAgent ? (
                            <DropdownMenuItem
                              onSelect={() =>
                                setConfiguring({
                                  id: agent.id,
                                  hostIds:
                                    agent.execution?.mode === 'managed-host'
                                      ? [...agent.execution.hostIds]
                                      : [],
                                })
                              }
                            >
                              {t('collab.agent.configure')}
                            </DropdownMenuItem>
                          ) : null}
                          {shares ? (
                            <DropdownMenuItem
                              onSelect={() =>
                                setSharing({ id: agent.id, name: agent.name })
                              }
                            >
                              {t('collab.agent.share')}
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuItem
                            disabled={pending}
                            onSelect={() =>
                              onSetAgentEnabled(agent.id, !agent.enabled)
                            }
                          >
                            {agent.enabled
                              ? t('collab.agent.pause')
                              : t('collab.agent.resume')}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={
                              agent.status === 'working' || agent.waiting > 0
                            }
                            onSelect={() => {
                              if (
                                window.confirm(
                                  t('collab.agent.retireConfirm', {
                                    name: agent.name,
                                  }),
                                )
                              ) {
                                onDeleteAgent(agent.id);
                              }
                            }}
                          >
                            {t('collab.agent.retire')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  )}
                </div>
                {configuring?.id === agent.id && onUpdateAgent ? (
                  <form
                    className={styles.agentConfig}
                    onSubmit={submitConfig(agent.id)}
                  >
                    <label className={styles.configLabel}>
                      {t('collab.config.description')}
                      <input
                        className={styles.field}
                        name="description"
                        defaultValue={agent.description ?? ''}
                        placeholder={t('collab.config.descriptionHint')}
                      />
                    </label>
                    <label className={styles.configLabel}>
                      {t('collab.config.instructions')}
                      <textarea
                        className={styles.field}
                        name="instructions"
                        rows={4}
                        defaultValue={agent.instructions ?? ''}
                        placeholder={t('collab.config.instructionsHint')}
                      />
                    </label>
                    <label className={styles.configLabel}>
                      {t('collab.config.agentType')}
                      <input
                        className={styles.field}
                        name="agentType"
                        disabled={configuring.hostIds.length > 0}
                        defaultValue={agent.agentType ?? ''}
                        placeholder={t('collab.config.workspaceDefault')}
                      />
                    </label>
                    <label className={styles.configLabel}>
                      {t('collab.config.model')}
                      <input
                        className={styles.field}
                        name="model"
                        disabled={configuring.hostIds.length > 0}
                        defaultValue={agent.model ?? ''}
                        placeholder={t('collab.config.workspaceDefault')}
                      />
                    </label>
                    <label className={styles.configLabel}>
                      {t('collab.config.maxRuns')}
                      <input
                        className={styles.field}
                        name="maxConcurrentRuns"
                        type="number"
                        min={1}
                        max={8}
                        defaultValue={agent.maxConcurrentRuns ?? 1}
                      />
                    </label>
                    {runtimeEntries.some(
                      (entry) => entry.kind === 'external',
                    ) ? (
                      <fieldset className={styles.configLabel}>
                        <legend>{t('collab.config.runtimes')}</legend>
                        {runtimeEntries
                          .filter((entry) => entry.kind === 'external')
                          .map((entry) => (
                            <label key={entry.id}>
                              <input
                                name="executionHostId"
                                type="checkbox"
                                value={entry.id}
                                checked={configuring.hostIds.includes(entry.id)}
                                disabled={
                                  !configuring.hostIds.includes(entry.id) &&
                                  !runtimePrograms(entry).includes(
                                    agent.execution?.provider ?? 'qwen',
                                  )
                                }
                                onChange={(event) => {
                                  const hostIds = event.target.checked
                                    ? [...configuring.hostIds, entry.id]
                                    : configuring.hostIds.filter(
                                        (id) => id !== entry.id,
                                      );
                                  setConfiguring({ id: agent.id, hostIds });
                                }}
                              />{' '}
                              {hostLabel(entry)} ·{' '}
                              {runtimePrograms(entry)
                                .map(programLabel)
                                .join(', ')}{' '}
                              · {statusLabel(entry.status)}
                            </label>
                          ))}
                        <span className={styles.configNote}>
                          {t(
                            configuring.hostIds.length > 0
                              ? 'collab.agent.hostPersona'
                              : 'collab.config.runtimesHint',
                          )}
                        </span>
                      </fieldset>
                    ) : null}
                    <p className={styles.configNote}>
                      {t('collab.config.note')}
                    </p>
                    <div className={styles.formActions}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfiguring(undefined)}
                      >
                        {t('collab.form.cancel')}
                      </Button>
                      <Button type="submit" size="sm" disabled={pending}>
                        {t('collab.config.save')}
                      </Button>
                    </div>
                  </form>
                ) : null}
              </Card>
            ))
          )}
        </section>

        {view === 'squads' ? (
          squads ? (
            <SquadsSection
              {...squads}
              agents={agents}
              pending={pending}
              connecting={connecting}
              creating={creatingSquad}
              onCreatingChange={setCreatingSquad}
              {...(onMentionAgent ? { onMention: onMentionAgent } : {})}
            />
          ) : (
            <SquadsEmpty />
          )
        ) : null}

        {view === 'runtime' && runtimeEntries.length > 0 ? (
          runtimeEntries.map((runtimeEntry) => (
            <section className={styles.runtimeCard} key={runtimeEntry.id}>
              <div className={styles.runtimeHeader}>
                <h2 className={styles.runtimeTitle}>
                  {hostLabel(runtimeEntry)}
                </h2>
                <p className={styles.configNote}>
                  {runtimeEntry.kind === 'local'
                    ? t('collab.runtime.localNote')
                    : t('collab.runtime.remoteNote')}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <strong
                  className={styles.runtimeStatus}
                  data-runtime-status={runtimeEntry.status}
                >
                  {statusLabel(runtimeEntry.status)}
                </strong>
                {runtimeEntry.kind === 'external' &&
                (onRemoveRuntime || onCreateJoinToken) ? (
                  <>
                    {onCreateJoinToken ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending}
                        onClick={() => {
                          setReplacingRuntime(runtimeEntry);
                          setAddingRuntime(true);
                        }}
                      >
                        {t('collab.runtime.replace')}
                      </Button>
                    ) : null}
                    {onRemoveRuntime ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={pending}
                        onClick={() => {
                          if (
                            window.confirm(
                              t('collab.runtime.removeConfirm', {
                                name: runtimeEntry.label,
                              }),
                            )
                          ) {
                            onRemoveRuntime(runtimeEntry.id);
                          }
                        }}
                      >
                        {t('collab.runtime.remove')}
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </div>
              <dl className={styles.runtimeFacts}>
                <div>
                  <dt>{t('collab.runtime.programs')}</dt>
                  <dd>
                    {runtimePrograms(runtimeEntry).map(programLabel).join(', ')}
                  </dd>
                </div>
                {runtimeEntry.workspaceCwd ? (
                  <div>
                    <dt>{t('collab.runtime.folder')}</dt>
                    <dd>
                      <code>{runtimeEntry.workspaceCwd}</code>
                    </dd>
                  </div>
                ) : null}
                <div>
                  <dt>{t('collab.runtime.agents')}</dt>
                  <dd>{runtimeEntry.agentCount ?? 0}</dd>
                </div>
                <div>
                  <dt>{t('collab.runtime.running')}</dt>
                  <dd>{runtimeEntry.runningTaskCount ?? 0}</dd>
                </div>
                <div>
                  <dt>{t('collab.runtime.queued')}</dt>
                  <dd>{runtimeEntry.queuedTaskCount ?? 0}</dd>
                </div>
              </dl>
              <details className="mt-4 text-xs text-muted-foreground">
                <summary className="cursor-pointer">
                  {t('collab.runtime.technical')}
                </summary>
                <p>{t('collab.runtime.id', { id: runtimeEntry.id })}</p>
                <p>
                  {t('collab.runtime.sessions', {
                    count: runtimeEntry.sessionCount ?? 0,
                  })}
                </p>
                {runtimeEntry.lastSeenAt && (
                  <p>
                    {t('collab.runtime.lastSeen', {
                      time: new Date(
                        runtimeEntry.lastSeenAt,
                      ).toLocaleTimeString(),
                    })}
                  </p>
                )}
              </details>
            </section>
          ))
        ) : view === 'runtime' ? (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ServerIcon />
              </EmptyMedia>
              <EmptyTitle>{t('collab.runtime.empty')}</EmptyTitle>
              <EmptyDescription>
                {t('collab.runtime.emptyHint')}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}
      </div>
      {runtimeDialogProps && (
        <>
          {/* One instance for adding, never remounted by a replacement in
              between: a join it sent, and its result, stay with it. */}
          <AddRuntimeDialog
            key="add-host"
            open={addingRuntime && !replacingRuntime}
            onOpenChange={setAddingRuntime}
            {...runtimeDialogProps}
          />
          {replacingRuntime ? (
            <AddRuntimeDialog
              key={replacingRuntime.id}
              open={addingRuntime}
              onOpenChange={(open) => {
                setAddingRuntime(open);
                if (!open) setReplacingRuntime(undefined);
              }}
              replacementTarget={replacingRuntime}
              {...runtimeDialogProps}
            />
          ) : null}
        </>
      )}
      {shares && sharing && (
        <ShareAgentDialog
          agentName={sharing.name}
          open
          onOpenChange={(open) => {
            if (!open) setSharing(undefined);
          }}
          onCreate={() => shares.create(sharing.id)}
          onList={() => shares.list(sharing.id)}
          onRevoke={(callerId) => shares.revoke(sharing.id, callerId)}
        />
      )}
    </div>
  );
}
