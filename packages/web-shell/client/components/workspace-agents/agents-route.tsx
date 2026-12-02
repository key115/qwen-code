/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agents ページのうち「ワークスペースのエージェント（ロスター）・
// ランタイム・スクワッド（squad）」を扱うデータ層付きのルートコンポーネント。
// - デーモンの HTTP API（./threads-api.ts の createThreadsHttpApi）からロスター等を 2 秒ごとにポーリングし、
//   表示は ./ThreadsPage.tsx に、新規エージェント作成は ../agents/AgentCreatePage.tsx に委譲する。
// - 呼び出し元: ./lazy-agents-route.tsx の LazyAgentsRoute（遅延読み込み）経由で
//   client/components/agents/AgentsManagerPage.tsx から表示される。
// - 書き込み操作（削除・有効化・更新・共有・ランタイム接続など）は mutate() で包み、
//   pending 表示・エラー表示・再取得を共通化している。
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';

import {
  ThreadsPage,
  type AgentWorkspaceView,
  type WorkspaceAgentRuntimeView,
  type WorkspaceAgentSummaryView,
} from './ThreadsPage';
import { connectExistingWith, joinCoordinatorWith } from './add-runtime-dialog';
import { AgentCreatePage } from '../agents/AgentCreatePage';
import { useI18n } from '../../i18n';
import { isAgentCollaborationEnabledForWorkspace } from '../../utils/workspace';
import { createThreadsHttpApi, type SquadInput } from './threads-api';
import type { SessionSquadView } from '@qwen-code/sdk/daemon';

/**
 * Roster polling cadence. The roster has no live stream (the thread-era
 * workspace stream went with threads); live run progress is shown in the chat
 * session from `session-events`, so a couple of seconds is enough here and
 * still lets the Add runtime dialog notice a newly joined runtime promptly.
 *
 * 日本語
 * ロスターのポーリング間隔。ロスターにはライブストリームが無い（スレッド時代のワークスペース
 * ストリームはスレッド機能とともに廃止された）。実行中の進捗はチャットセッション側で
 * `session-events` から表示されるので、ここは数秒間隔で十分であり、それでも「ランタイムを追加」
 * ダイアログが新たに参加したランタイムをすぐに検知できる。
 */
const REFRESH_MS = 2_000;

// 【補足】props: initialView（最初に開くタブ）、workspaceCwd（対象ワークスペースを固定する場合のパス）、
// onOpenDefinitions（エージェント定義画面を開く）、onMentionAgent（チャットへ @名前 を挿入）。
export interface AgentsRouteProps {
  /** `new-agent` opens straight into the New agent page. （`new-agent` を指定すると最初から新規エージェント作成ページを開く） */
  initialView?: AgentWorkspaceView | 'new-agent';
  workspaceCwd?: string;
  onOpenDefinitions?: () => void;
  /** Puts `@name ` into the chat composer; absent hides the card button. （チャット入力欄に `@name ` を入れる。未指定ならカードのボタンを隠す） */
  onMentionAgent?: (name: string) => void;
}

/**
 * The Agents page with its data: the workspace's roster and runtimes, kept
 * fresh by polling.
 *
 * 日本語
 * データ付きの Agents ページ: ワークスペースのロスターとランタイムを、ポーリングで最新に保つ。
 */
export function AgentsRoute({
  initialView,
  workspaceCwd: boundWorkspaceCwd,
  onOpenDefinitions,
  onMentionAgent,
}: AgentsRouteProps) {
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const workspace = useWorkspace();
  const connection = useConnection();
  // 【補足】エージェント協調（collaboration）機能が有効なワークスペースだけを候補にする。
  const collaborationWorkspaces = useMemo(
    () =>
      (workspace.capabilities?.workspaces ?? []).filter((entry) =>
        isAgentCollaborationEnabledForWorkspace(
          workspace.capabilities,
          entry.cwd,
        ),
      ),
    [workspace.capabilities],
  );
  // 【補足】対象ワークスペースの決定: props で固定 → 接続中セッションのワークスペース → primary → 先頭。
  // 決まった候補で協調機能が無効な場合、props で固定されていれば undefined（=「ワークスペースなし」表示）、
  // そうでなければ協調機能が有効なワークスペースへフォールバックする。
  const requestedWorkspaceCwd =
    boundWorkspaceCwd ??
    connection.workspaceCwd ??
    collaborationWorkspaces.find((entry) => entry.primary)?.cwd ??
    collaborationWorkspaces[0]?.cwd;
  const workspaceCwd = isAgentCollaborationEnabledForWorkspace(
    workspace.capabilities,
    requestedWorkspaceCwd,
  )
    ? requestedWorkspaceCwd
    : boundWorkspaceCwd
      ? undefined
      : (collaborationWorkspaces.find((entry) => entry.primary)?.cwd ??
        collaborationWorkspaces[0]?.cwd);
  // 【補足】対象ワークスペース用の HTTP API クライアント。接続先やトークンが変わったときだけ作り直す。
  const client = useMemo(
    () =>
      workspaceCwd
        ? createThreadsHttpApi(
            workspace.baseUrl,
            workspace.token,
            workspaceCwd,
            workspace.client,
          )
        : undefined,
    [workspace.baseUrl, workspace.token, workspace.client, workspaceCwd],
  );
  const { t } = useI18n();
  const [agents, setAgents] = useState<WorkspaceAgentSummaryView[]>([]);
  const [runtimes, setRuntimes] = useState<WorkspaceAgentRuntimeView[]>([]);
  const [squads, setSquads] = useState<SessionSquadView[] | undefined>();
  const [view, setView] = useState<AgentWorkspaceView>(
    initialView === undefined || initialView === 'new-agent'
      ? 'agents'
      : initialView,
  );
  // 【補足】pending: mutate() による書き込み操作の実行中フラグ（ボタンの無効化などに使う）。
  const [pending, setPending] = useState(false);
  // A join or remote connect from a runtime dialog in flight. Apart from
  // `pending`, which another action could clear meanwhile.
  // ランタイムダイアログからの参加（join）またはリモート接続が進行中であることを示す。
  // `pending` とは別にしている（`pending` はその間に別の操作でクリアされ得るため）。
  const [connecting, setConnecting] = useState(false);
  // Set while the New agent page is open; may name the runtime to preselect.
  // 新規エージェントページを開いている間だけ設定される。事前選択するランタイム（hostId）を含む場合がある。
  const [creatingAgent, setCreatingAgent] = useState<
    { hostId?: string } | undefined
  >(initialView === 'new-agent' ? {} : undefined);
  const [refreshError, setRefreshError] = useState<string | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  // 【補足】操作エラーを優先し、無ければポーリングのエラーを表示する。
  const error = actionError ?? refreshError;
  // 【補足】競合対策用の ref:
  // - activeClient: 非同期処理の完了時点で、クライアント（=ワークスペース）が変わっていないか確認する。
  // - refreshSequence: refresh 呼び出しごとに増やす連番。
  // - appliedRefresh: 画面に反映済みの最新連番。これより古い応答は捨てる（遅れて届いた古い結果で上書きしない）。
  const activeClient = useRef(client);
  activeClient.current = client;
  const refreshSequence = useRef(0);
  const appliedRefresh = useRef(0);

  // 【補足】親から initialView が変わったらタブを追従させる。
  useEffect(() => {
    if (initialView && initialView !== 'new-agent') setView(initialView);
  }, [initialView]);

  // 【補足】ロスター（エージェント + ランタイム）とスクワッド一覧を並行取得して状態に反映する。
  // デーモンが利用不可のときは何もしない（エラー表示もしない。可用性の表示は別コンポーネントが担う）。
  const refresh = useCallback(async () => {
    if (
      !available ||
      !client ||
      (availability && availability.getSnapshot() !== 'available')
    )
      return;
    const sequence = ++refreshSequence.current;
    try {
      const [next, squadList] = await Promise.all([
        client.listAgents(),
        // An older daemon has no squad routes: the Squads view shows empty.
        // A failed poll is not "no squads": keep the list (and an open form)
        // already on screen until a poll succeeds.
        // 古いデーモンにはスクワッドのルートが無い: その場合スクワッド画面は空表示になる。
        // ポーリングの失敗は「スクワッドなし」ではない: 成功するまで、既に表示中の一覧（と開いているフォーム）を保持する。
        // 【補足】結果は undefined（API なし）/ { list }（成功）/ { failed: true }（失敗）の 3 通り。
        client.listSquads
          ? client.listSquads().then(
              (list) => ({ list }),
              () => ({ failed: true as const }),
            )
          : Promise.resolve(undefined),
      ]);
      if (activeClient.current !== client || sequence < appliedRefresh.current)
        return;
      appliedRefresh.current = sequence;
      setAgents(next.agents);
      // 【補足】新しいデーモンは runtimes（配列）、古いデーモンは runtime（単数）を返すので両対応する。
      setRuntimes(next.runtimes ?? (next.runtime ? [next.runtime] : []));
      if (!squadList) setSquads(undefined);
      else if ('list' in squadList) setSquads(squadList.list?.squads);
      setRefreshError(undefined);
    } catch (cause) {
      if (
        isDaemonUnavailableError(cause) ||
        (availability && availability.getSnapshot() !== 'available')
      )
        return;
      if (activeClient.current !== client || sequence < appliedRefresh.current)
        return;
      appliedRefresh.current = sequence;
      setRefreshError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [availability, available, client]);

  // 【補足】setInterval 内では常に最新の refresh を呼びたいが、refresh を依存配列に入れると
  // 再生成のたびにタイマーが張り直されてしまう。そこで ref 経由で最新関数を参照する（React の定番パターン）。
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!available || !client) return;
    const poll = setInterval(() => void refreshRef.current(), REFRESH_MS);
    return () => clearInterval(poll);
  }, [available, client]);

  // A 2xx body can carry `dispatchError`: the record was saved but its runs
  // did not start. Surface it after the refetch, so the saved state shows.
  // 2xx の本文に `dispatchError` が含まれることがある: レコードは保存されたが、その実行は開始されなかった場合。
  // 再取得の後で表示することで、保存された状態が画面に出た上でエラーを示す。
  const reportDispatch = useCallback(
    (result: unknown) => {
      const dispatchError =
        result !== null && typeof result === 'object'
          ? (result as { dispatchError?: unknown }).dispatchError
          : undefined;
      if (typeof dispatchError === 'string') {
        setActionError(
          t('collab.error.dispatchAfterSave', { error: dispatchError }),
        );
      }
    },
    [t],
  );

  // 【補足】書き込み操作の共通ラッパー。pending を立て、操作 → 再取得 → dispatchError の報告を行い、
  // 成功なら true、例外なら actionError を設定して false を返す（ダイアログ側が結果で閉じるか判断する）。
  const mutate = useCallback(
    async (action: () => Promise<unknown>) => {
      setPending(true);
      setActionError(undefined);
      try {
        const result = await action();
        await refresh();
        reportDispatch(result);
      } catch (cause) {
        setActionError(cause instanceof Error ? cause.message : String(cause));
        return false;
      } finally {
        setPending(false);
      }
      return true;
    },
    [refresh, reportDispatch],
  );

  // 【補足】協調機能が有効なワークスペースが無い場合は案内だけを表示する。
  if (!client) {
    return <p role="alert">{t('collab.noWorkspace')}</p>;
  }

  const localRuntimePrograms = runtimes.find(
    (entry) => entry.kind === 'local',
  )?.programs;

  // 【補足】新規エージェント作成中は作成ページに切り替える。外部ランタイム（external）を実行先候補として渡し、
  // ローカルランタイムが対応するプログラム一覧があれば渡す（条件付きのスプレッド `{...(cond ? {...} : {})}` で
  // プロパティ自体を省略できる。undefined を明示的に渡すのとは区別される）。
  if (creatingAgent) {
    return (
      <AgentCreatePage
        initialScope="workspace"
        workspaceCwd={workspaceCwd}
        executionHosts={runtimes.filter((entry) => entry.kind === 'external')}
        {...(localRuntimePrograms
          ? { localPrograms: localRuntimePrograms }
          : {})}
        {...(creatingAgent.hostId
          ? { initialHostId: creatingAgent.hostId }
          : {})}
        onCancel={() => setCreatingAgent(undefined)}
        onCreated={() => setCreatingAgent(undefined)}
        onSaveWorkspaceAgent={async (input) => {
          const result = await client.createAgent(input);
          await refresh();
          reportDispatch(result);
        }}
      />
    );
  }

  // 【補足】クライアント API のうち任意（optional）のメソッドを分割代入で取り出す。古いデーモンでは存在しないことがあり、
  // 揃っていない機能は ThreadsPage に渡さず、UI 側でボタン等が出ないようにする。
  const {
    createShare,
    listShares,
    revokeShare,
    removeHost,
    connectRemoteHost,
    joinCoordinator,
    createSquad,
    updateSquad,
    retireSquad,
  } = client;
  // 【補足】共有（share）機能は create / list / revoke の 3 つが揃っているときだけ有効にする。
  const shares =
    createShare && listShares && revokeShare
      ? {
          create: createShare,
          list: async (agentId: string) => (await listShares(agentId)).shares,
          revoke: revokeShare,
        }
      : undefined;

  return (
    <>
      {error ? (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <ThreadsPage
        agents={agents}
        view={view}
        onViewChange={setView}
        runtimes={runtimes}
        onConnectRemoteHost={
          connectRemoteHost
            ? connectExistingWith(mutate, connectRemoteHost, setConnecting)
            : undefined
        }
        onJoinCoordinator={
          // Errors stay in the dialog, beside the link that caused them.
          // エラーは、原因となったリンクの横（ダイアログ内）に表示したままにする（mutate を通さない理由）。
          joinCoordinator
            ? joinCoordinatorWith(joinCoordinator, setConnecting)
            : undefined
        }
        onMentionAgent={onMentionAgent}
        pending={pending}
        connecting={connecting}
        onDeleteAgent={(id) => void mutate(() => client.deleteAgent(id))}
        onSetAgentEnabled={(id, enabled) =>
          void mutate(() => client.setAgentEnabled(id, enabled))
        }
        onUpdateAgent={(id, patch) =>
          void mutate(() => client.updateAgent(id, patch))
        }
        onOpenAgentBuilder={(hostId) => setCreatingAgent({ hostId })}
        {...(client.createJoinToken
          ? { onCreateJoinToken: client.createJoinToken }
          : {})}
        {...(removeHost
          ? {
              onRemoveRuntime: (hostId: string) =>
                void mutate(() => removeHost(hostId)),
            }
          : {})}
        {...(shares ? { shares } : {})}
        {...(squads && createSquad && updateSquad && retireSquad
          ? {
              squads: {
                squads,
                onCreate: (input: SquadInput) =>
                  mutate(() => createSquad(input)),
                onUpdate: (id: string, input: SquadInput) =>
                  mutate(() => updateSquad(id, input)),
                onRetire: (id: string) => void mutate(() => retireSquad(id)),
              },
            }
          : {})}
        {...(onOpenDefinitions ? { onOpenDefinitions } : {})}
        hostServerUrl={workspace.baseUrl}
      />
    </>
  );
}
