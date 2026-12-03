/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペース単位で daemon（qwen serve）を操作する関数群
// （DaemonWorkspaceActions, ./types.ts）を生成する。セッション一覧・チャネル・MCP・スキル・
// 拡張機能・設定・メモリ・エージェント・ファイル・定期実行タスク・ゴール・認証・ワークスペース管理など、
// Web Shell の設定画面やサイドバーが使う「ワークスペース全体」の操作がほぼすべてここにある。
// - 生成元: ./DaemonWorkspaceProvider.tsx の createDaemonWorkspaceActions() 呼び出し。
// - 利用元: ./hooks/*.ts（useDaemonMcp, useDaemonAuth 等）や各画面が useDaemonWorkspaceActions() で取得。
// - 共通パターン: requireClient() で接続済みの DaemonClient を取得 → SDK メソッドを呼ぶ →
//   withActionTimeout()（既定 30 秒、utils/action-timeout.ts）でタイムアウトを掛ける。
//   SDK に未実装のルートは requestRest() で生の REST 呼び出しを行う。
// セッション単位の操作（プロンプト送信など）は ../session/actions.ts 側にある。
import {
  EXTENSION_ARCHIVE_UPLOAD_TIMEOUT_MS,
  DaemonClient,
  DaemonHttpError,
  type GoalControlRequest,
  type GoalSnapshotV2,
  type GoalStateResponse,
} from '@qwen-code/sdk/daemon';
import { withActionTimeout } from '../timing.js';
import { createDaemonRestRequest } from '../rest-request.js';
import type {
  DaemonAutofixPrWatchList,
  DaemonChannelObservedContacts,
  DaemonDirectoryListing,
  DaemonFileStat,
  DaemonGoal,
  DaemonInputHistoryKind,
  DaemonScheduledTask,
  DaemonWorkspaceActions,
  DaemonWorkspaceDirectoryPickerResult,
  DaemonWorkspacePathSuggestions,
} from './types.js';

// 【補足】説明文から LLM でサブエージェント定義を生成する処理は時間がかかるため、
// 既定の 30 秒ではなく 5 分半のタイムアウトを使う。
const AGENT_GENERATE_TIMEOUT_MS = 330_000;

// 【補足】`value is DaemonGoal` は型ガード（type guard）。true を返した分岐では TypeScript が
// value を DaemonGoal 型として扱う（Java の instanceof チェック後のキャストを関数化したもの）。
// daemon から来た JSON がバージョン 2 のゴールスナップショット形式（v=2、activity が既知の値、
// goal が null かオブジェクト）を満たすかを実行時に検証する。listGoals() で不正な要素を除外するのに使う。
function hasGoalSnapshot(value: unknown): value is DaemonGoal {
  if (!value || typeof value !== 'object') return false;
  const snapshot = (value as { snapshot?: unknown }).snapshot;
  if (!snapshot || typeof snapshot !== 'object') return false;
  const candidate = snapshot as Partial<GoalSnapshotV2>;
  if (
    candidate.v !== 2 ||
    (candidate.activity !== 'idle' &&
      candidate.activity !== 'running' &&
      candidate.activity !== 'verifying')
  ) {
    return false;
  }
  return candidate.goal === null || typeof candidate.goal === 'object';
}

// 【補足】生成時の引数。getClient / getWorkspaceCwd は値ではなく関数で受け取り、各操作の
// 呼び出し時点で最新のクライアントと作業ディレクトリを読む（プロバイダー側で ref を返している）。
export interface CreateDaemonWorkspaceActionsArgs {
  getClient: () => DaemonClient | undefined;
  getWorkspaceCwd: () => string | undefined;
  baseUrl: string;
  token?: string;
}

export function createDaemonWorkspaceActions({
  getClient,
  getWorkspaceCwd,
  baseUrl,
  token,
}: CreateDaemonWorkspaceActionsArgs): DaemonWorkspaceActions {
  // Login cleanup must outlive disposal of the workspace transport.
  // ログインの後始末は、ワークスペースの通信層が破棄された後まで生き残らなければならない。
  // 【補足】そのため Qwen サブスクリプション系の呼び出しは、共有クライアントではなく呼び出しごとに
  // 使い捨ての DaemonClient を作り、終了時（finally）に破棄する。`<T>` はジェネリクスで、
  // run が返す Promise の中身の型をそのまま戻り値の型にする。
  const subscriptionRequest = async <T>(
    run: (client: DaemonClient) => Promise<T>,
  ): Promise<T> => {
    const client = new DaemonClient({ baseUrl, token });
    try {
      return await run(client);
    } finally {
      client.dispose();
    }
  };
  // 【補足】SDK にメソッドが無いルート用の生 REST 呼び出し。完全な URL を daemon 内のルートパスに
  // 戻してから、../rest-request.ts の関数（接続可否の報告やタイムアウト付き）に委ねる。
  const requestRest = (url: URL, init: RequestInit) =>
    createDaemonRestRequest(
      baseUrl,
      token,
      getClient(),
    )(daemonRoutePath(url, baseUrl), init);
  // 【補足】以下はオブジェクトリテラルで DaemonWorkspaceActions の各メソッドを実装している。
  // 多くは「requireClient → SDK 呼び出し → withActionTimeout」の定型。workspaceCwd 引数を取る
  // メソッドは、現在のワークスペースと異なる場合に client.workspaceByCwd(...) で対象を切り替える。
  return {
    // 【補足】UI 言語の変更。scope='workspace' ならそのワークスペースの設定、それ以外はユーザー設定に保存する。
    async setUiLanguage(language, scope, workspaceCwd) {
      const client = requireClient(getClient, 'Change UI language failed');
      if (scope === 'workspace' && !workspaceCwd) {
        throw new Error('The selected workspace is unavailable');
      }
      return withActionTimeout(
        scope === 'workspace' && workspaceCwd
          ? client.workspaceByCwd(workspaceCwd).setUiLanguage(language)
          : client.setUserLanguage(language),
        'Change UI language timed out',
      );
    },
    // 【補足】セッション一覧系。作業ディレクトリが未確定なら空を返す（例外にはしない）。
    async listSessions(options) {
      const client = requireClient(getClient, 'List sessions failed');
      const cwd = getWorkspaceCwd();
      if (!cwd) return [];
      return withActionTimeout(
        client
          .listWorkspaceSessionsPage(cwd, options)
          .then((page) => page.sessions),
        'List sessions timed out',
      );
    },

    async listSessionsPage(options) {
      const client = requireClient(getClient, 'List sessions failed');
      const cwd = getWorkspaceCwd();
      if (!cwd) return { sessions: [] };
      return withActionTimeout(
        client.listWorkspaceSessionsPage(cwd, options),
        'List sessions timed out',
      );
    },

    async listSessionGroups(workspaceCwd) {
      const client = requireClient(getClient, 'List session groups failed');
      const currentCwd = getWorkspaceCwd();
      const targetCwd = workspaceCwd ?? currentCwd;
      if (!targetCwd) return { groups: [], colorOptions: [] };
      return withActionTimeout(
        workspaceCwd && workspaceCwd !== currentCwd
          ? client.workspaceByCwd(workspaceCwd).listSessionGroups()
          : client.listSessionGroups(targetCwd),
        'List session groups timed out',
      );
    },

    async createSessionGroup(input, workspaceCwd) {
      const client = requireClient(getClient, 'Create session group failed');
      const currentCwd = getWorkspaceCwd();
      const targetCwd = workspaceCwd ?? requireWorkspaceCwd(getWorkspaceCwd);
      return withActionTimeout(
        workspaceCwd && workspaceCwd !== currentCwd
          ? client.workspaceByCwd(workspaceCwd).createSessionGroup(input)
          : client.createSessionGroup(targetCwd, input),
        'Create session group timed out',
      );
    },

    async updateSessionGroup(groupId, update) {
      const client = requireClient(getClient, 'Update session group failed');
      const cwd = requireWorkspaceCwd(getWorkspaceCwd);
      return withActionTimeout(
        client.updateSessionGroup(cwd, groupId, update),
        'Update session group timed out',
      );
    },

    async deleteSessionGroup(groupId) {
      const client = requireClient(getClient, 'Delete session group failed');
      const cwd = requireWorkspaceCwd(getWorkspaceCwd);
      return withActionTimeout(
        client.deleteSessionGroup(cwd, groupId),
        'Delete session group timed out',
      );
    },

    async updateSessionOrganization(sessionId, update) {
      const client = requireClient(
        getClient,
        'Update session organization failed',
      );
      return withActionTimeout(
        client.updateSessionOrganization(sessionId, update),
        'Update session organization timed out',
      );
    },

    // 【補足】単一セッションの削除・アーカイブ・復元は、一括 API に 1 件だけ渡して呼ぶ。
    // エラーがあれば最初のエラーを例外にし、「処理済み」または「すでにその状態」なら true を返す。
    async deleteSession(sessionId: string) {
      const client = requireClient(getClient, 'Delete session failed');
      const result = await withActionTimeout(
        client.deleteSessionsData([sessionId]),
        'Delete session timed out',
      );
      if (result.errors.length > 0) {
        throw new Error(result.errors[0].error);
      }
      return result.removed.length > 0 || result.notFound.length > 0;
    },

    async deleteSessions(sessionIds: string[]) {
      const client = requireClient(getClient, 'Delete sessions failed');
      return withActionTimeout(
        client.deleteSessionsData(sessionIds),
        'Delete sessions timed out',
      );
    },

    async exportSession(sessionId, format = 'html') {
      const client = requireClient(getClient, 'Export session failed');
      return withActionTimeout(
        client.exportSession(sessionId, { format }),
        'Export session timed out',
      );
    },

    async archiveSession(sessionId: string) {
      const client = requireClient(getClient, 'Archive session failed');
      const result = await withActionTimeout(
        client.archiveSessionsData([sessionId]),
        'Archive session timed out',
      );
      if (result.errors.length > 0) {
        throw new Error(result.errors[0].error);
      }
      return result.archived.length > 0 || result.alreadyArchived.length > 0;
    },

    async unarchiveSession(sessionId: string) {
      const client = requireClient(getClient, 'Unarchive session failed');
      const result = await withActionTimeout(
        client.unarchiveSessionsData([sessionId]),
        'Unarchive session timed out',
      );
      if (result.errors.length > 0) {
        throw new Error(result.errors[0].error);
      }
      return result.unarchived.length > 0 || result.alreadyActive.length > 0;
    },

    // 【補足】チャネル（外部チャットサービスとの連携）関連。種別カタログと現在の設定を
    // Promise.all で並行取得する（Java の CompletableFuture.allOf に相当）。
    async loadChannels() {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Load channels failed',
      );
      const [catalog, snapshot] = await withActionTimeout(
        Promise.all([
          workspace.workspaceChannelTypes(),
          workspace.workspaceChannels(),
        ]),
        'Load channels timed out',
      );
      return { catalog, snapshot };
    },

    async listChannelObservedContacts(workspaceId) {
      requireClient(getClient, 'Load observed channel contacts failed');
      const path = workspaceId
        ? `/workspaces/${encodeURIComponent(workspaceId)}/channel/observed-contacts`
        : '/workspace/channel/observed-contacts';
      const res = await withActionTimeout(
        requestRest(createDaemonRequestUrl(baseUrl, path), {
          headers: createDaemonHeaders(token),
        }),
        'Load observed channel contacts timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, `GET ${path}`));
      }
      return (await res.json()) as DaemonChannelObservedContacts;
    },

    async listChannelEvents(query) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Load channel events failed',
      );
      return withActionTimeout(
        workspace.workspaceChannelEvents(query),
        'Load channel events timed out',
      );
    },

    async upsertChannel(name, request) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Update channel failed',
      );
      return workspace.upsertWorkspaceChannel(name, request);
    },

    async removeChannel(name, request) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Remove channel failed',
      );
      return workspace.deleteWorkspaceChannel(name, request);
    },

    async setChannelStartup(name, request) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Update channel startup failed',
      );
      return workspace.setWorkspaceChannelStartup(name, request);
    },

    async startChannel(name) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Start channel failed',
      );
      return workspace.startWorkspaceChannel(name);
    },

    async stopChannel(name) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Stop channel failed',
      );
      return workspace.stopWorkspaceChannel(name);
    },

    async restartChannel(name) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Restart channel failed',
      );
      return workspace.restartWorkspaceChannel(name);
    },

    channelQrLogin: {
      async start(name, clientId) {
        const workspace = requireWorkspaceClient(
          getClient,
          getWorkspaceCwd,
          'Start channel QR login failed',
        );
        return workspace.startWorkspaceChannelQrLogin(name, { clientId });
      },

      async state(loginId, clientId) {
        const workspace = requireWorkspaceClient(
          getClient,
          getWorkspaceCwd,
          'Load channel QR login failed',
        );
        return withActionTimeout(
          workspace.workspaceChannelQrLogin(loginId, { clientId }),
          'Load channel QR login timed out',
        );
      },

      async cancel(loginId, clientId) {
        const workspace = requireWorkspaceClient(
          getClient,
          getWorkspaceCwd,
          'Cancel channel QR login failed',
        );
        return workspace.cancelWorkspaceChannelQrLogin(loginId, { clientId });
      },

      async release(loginId, clientId, workspaceCwd) {
        // A raw REST call rather than the SDK method: the release must survive
        // the document, and only `keepalive` does that. Same shape as
        // detachDaemonClient, which exists for the same reason.
        // SDK のメソッドではなく生の REST 呼び出しを使う。この解放はページ（document）の破棄後も
        // 完了しなければならず、それができるのは `keepalive` だけだからだ。同じ理由で存在する
        // detachDaemonClient と同じ形にしている。
        // 【補足】fetch の keepalive: true は、タブを閉じる・遷移する最中でもリクエストを送り切る指定。
        const cwd = workspaceCwd ?? getWorkspaceCwd();
        if (!cwd) return;
        const path = `/workspaces/${encodeURIComponent(cwd)}/channel-qr-logins/${encodeURIComponent(loginId)}`;
        const headers: Record<string, string> = {
          ...(createDaemonHeaders(token) as Record<string, string>),
        };
        if (clientId) headers['X-Qwen-Client-Id'] = clientId;
        await requestRest(createDaemonRequestUrl(baseUrl, path), {
          method: 'DELETE',
          keepalive: true,
          headers,
        });
      },
    },

    channelPairing: {
      async list(name) {
        const workspace = requireWorkspaceClient(
          getClient,
          getWorkspaceCwd,
          'Load channel pairing requests failed',
        );
        return withActionTimeout(
          workspace.workspaceChannelPairingRequests(name),
          'Load channel pairing requests timed out',
        );
      },

      async approve(name, code) {
        const workspace = requireWorkspaceClient(
          getClient,
          getWorkspaceCwd,
          'Approve channel pairing failed',
        );
        return workspace.approveWorkspaceChannelPairing(name, { code });
      },

      async approvals(name) {
        const workspace = requireWorkspaceClient(
          getClient,
          getWorkspaceCwd,
          'Load channel pairing approvals failed',
        );
        return withActionTimeout(
          workspace.workspaceChannelPairingApprovals(name),
          'Load channel pairing approvals timed out',
        );
      },

      async revoke(name, request) {
        const workspace = requireWorkspaceClient(
          getClient,
          getWorkspaceCwd,
          'Revoke channel pairing approval failed',
        );
        return workspace.revokeWorkspaceChannelPairingApproval(name, request);
      },
    },

    // 【補足】ワークスペースのランタイム（エージェント実行環境）を起動・初期化する。起動には時間が
    // かかり得るので 62 秒のタイムアウト（daemon 側の待ち時間より少し長くしている【推測】）。
    async ensureRuntime() {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Initialize workspace runtime failed',
      );
      return withActionTimeout(
        workspace.ensureRuntime(),
        'Initialize workspace runtime timed out',
        62_000,
      );
    },

    // 【補足】MCP（Model Context Protocol）サーバー関連の操作。設定の読み取り、実行時状態、
    // 再読み込み・再起動（最長 5 分）、ツール/リソース一覧の取得など。
    async loadMcpConfig() {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Load MCP configuration failed',
      );
      return withActionTimeout(
        workspace.mcpConfig(),
        'Load MCP configuration timed out',
      );
    },

    async loadMcpStatus() {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Load MCP status failed',
      );
      return withActionTimeout(
        workspace.runtimeMcp(),
        'Load MCP status timed out',
      );
    },

    async initializeMcp() {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Initialize MCP failed',
      );
      return withActionTimeout(
        workspace.ensureRuntime().then(() => ({ accepted: true })),
        'Initialize MCP timed out',
        62_000,
      );
    },

    async reloadMcp() {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Reload MCP failed',
      );
      return withActionTimeout(
        workspace.reloadRuntimeMcp(),
        'Reload MCP timed out',
        5 * 60_000,
      );
    },

    async loadMcpTools(serverName) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Load MCP tools failed',
      );
      return withActionTimeout(
        workspace.runtimeMcpTools(serverName),
        'Load MCP tools timed out',
      );
    },

    async loadMcpResources(serverName) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Load MCP resources failed',
      );
      return withActionTimeout(
        workspace.runtimeMcpResources(serverName),
        'Load MCP resources timed out',
      );
    },

    async restartMcpServer(serverName) {
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Restart MCP server failed',
      );
      return withActionTimeout(
        workspace.restartRuntimeMcpServer(serverName),
        'Restart MCP server timed out',
        5 * 60_000,
      );
    },

    // 【補足】MCP サーバーの管理操作。
    // - enable: ユーザー設定とワークスペース設定の両方で有効化する。
    // - disable: 設定を読み、サーバーがユーザー設定にだけ定義されていればユーザー側、それ以外は
    //   ワークスペース側で無効化する（定義されている層を正しく書き換えるため）。
    //   いずれも各層の結果の changed を OR で集約し、どの層も changed を返さなければ省略する。
    // - それ以外（再接続・認証など）はランタイムに委譲。authenticate は OAuth 等で人の操作を
    //   待つため 10 分、他は 5 分のタイムアウト。
    // `config!` の `!` は非 null アサーション（null でないとコンパイラに伝える。実行時チェックはない）。
    async manageMcpServer(serverName, action) {
      const client = requireClient(getClient, 'Manage MCP server failed');
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Manage MCP server failed',
      );
      const timeoutMs = action === 'authenticate' ? 10 * 60_000 : 5 * 60_000;
      if (action === 'enable' || action === 'disable') {
        const config =
          action === 'disable' ? await workspace.mcpConfig() : undefined;
        const scopes =
          action === 'enable'
            ? (['user', 'workspace'] as const)
            : [
                Object.hasOwn(config!.user, serverName) &&
                !Object.hasOwn(config!.workspace, serverName)
                  ? ('user' as const)
                  : ('workspace' as const),
              ];
        let changed: boolean | undefined;
        for (const scope of scopes) {
          const result = await (scope === 'workspace'
            ? workspace.setMcpServerEnabled(serverName, action === 'enable')
            : client.setUserMcpServerEnabled(serverName, action === 'enable'));
          if (result.changed !== undefined) {
            changed = (changed ?? false) || result.changed;
          }
        }
        return {
          serverName,
          action,
          ok: true,
          ...(changed === undefined ? {} : { changed }),
        };
      }
      return withActionTimeout(
        workspace.manageRuntimeMcpServer(serverName, action),
        'Manage MCP server timed out',
        timeoutMs,
      );
    },

    async addRuntimeMcpServer(request) {
      const client = requireClient(getClient, 'Add MCP server failed');
      return withActionTimeout(
        client.addRuntimeMcpServer(request),
        'Add MCP server timed out',
        5 * 60_000,
      );
    },

    async removeRuntimeMcpServer(name) {
      const client = requireClient(getClient, 'Remove MCP server failed');
      return withActionTimeout(
        client.removeRuntimeMcpServer(name),
        'Remove MCP server timed out',
        5 * 60_000,
      );
    },

    // 【補足】以下 3 つは scope に応じてユーザー設定（client.*User*）かワークスペース設定
    // （workspace.*）のどちらかを書き換える。タイムアウトは掛けていない。
    async setMcpServer(name, scope, config) {
      const client = requireClient(getClient, 'Save MCP server failed');
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Save MCP server failed',
      );
      return scope === 'user'
        ? client.setUserMcpServer(name, config)
        : workspace.setMcpServer(name, config);
    },

    async removeMcpServer(name, scope) {
      const client = requireClient(getClient, 'Remove MCP server failed');
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Remove MCP server failed',
      );
      return scope === 'user'
        ? client.removeUserMcpServer(name)
        : workspace.removeMcpServer(name);
    },

    async setMcpServerEnabled(name, scope, enabled) {
      const client = requireClient(getClient, 'Update MCP server failed');
      const workspace = requireWorkspaceClient(
        getClient,
        getWorkspaceCwd,
        'Update MCP server failed',
      );
      return scope === 'user'
        ? client.setUserMcpServerEnabled(name, enabled)
        : workspace.setMcpServerEnabled(name, enabled);
    },

    async loadDaemonStatus(detail) {
      const client = requireClient(getClient, 'Load daemon status failed');
      return withActionTimeout(
        client.daemonStatus(detail),
        'Load daemon status timed out',
      );
    },

    async loadUsageDashboard(opts) {
      const client = requireClient(getClient, 'Load usage dashboard failed');
      return withActionTimeout(
        client.usageDashboard(opts),
        'Load usage dashboard timed out',
      );
    },

    async loadSkillsStatus() {
      const client = requireClient(getClient, 'Load skills failed');
      return withActionTimeout(
        client.workspaceSkills(),
        'Load skills timed out',
      );
    },

    async setWorkspaceSkillEnabled(skillName, enabled) {
      const client = requireClient(getClient, 'Set skill enabled failed');
      return withActionTimeout(
        client.setWorkspaceSkillEnabled(skillName, enabled),
        'Set skill enabled timed out',
      );
    },

    async installWorkspaceSkill(request) {
      const client = requireClient(getClient, 'Install skill failed');
      return withActionTimeout(
        client.installWorkspaceSkill(request),
        'Install skill timed out',
      );
    },

    async deleteWorkspaceSkill(skillName, scope) {
      const client = requireClient(getClient, 'Delete skill failed');
      return withActionTimeout(
        client.deleteWorkspaceSkill(skillName, scope),
        'Delete skill timed out',
      );
    },

    async loadExtensionsStatus() {
      const client = requireClient(getClient, 'Load extensions failed');
      return withActionTimeout(
        client.workspaceExtensions(),
        'Load extensions timed out',
      );
    },

    async loadExtensionSummaries() {
      const client = requireClient(getClient, 'Load extensions failed');
      return withActionTimeout(
        client.workspaceExtensionSummaries(),
        'Load extensions timed out',
      );
    },

    async loadExtensionDetails(name) {
      const client = requireClient(getClient, 'Load extension details failed');
      return withActionTimeout(
        client.workspaceExtensionDetails(name),
        'Load extension details timed out',
      );
    },

    async loadToolsStatus() {
      const client = requireClient(getClient, 'Load tools failed');
      return withActionTimeout(client.workspaceTools(), 'Load tools timed out');
    },

    // 【補足】ACP（Agent Client Protocol）の子プロセスを事前起動（予熱）しておく。daemon 側に
    // timeoutMs を渡した場合は、通信の余裕として 2 秒足した値をクライアント側のタイムアウトにする。
    async preheatAcp(timeoutMs) {
      const client = requireClient(getClient, 'Preheat ACP failed');
      return withActionTimeout(
        client.workspaceAcpPreheat(timeoutMs),
        'Preheat ACP timed out',
        timeoutMs === undefined ? undefined : timeoutMs + 2_000,
      );
    },

    async setWorkspaceToolEnabled(toolName, enabled) {
      const client = requireClient(getClient, 'Set tool enabled failed');
      return withActionTimeout(
        client.setWorkspaceToolEnabled(toolName, enabled),
        'Set tool enabled timed out',
      );
    },

    async loadSettingsStatus() {
      const client = requireClient(getClient, 'Load settings failed');
      return withActionTimeout(
        client.workspaceSettings(),
        'Load settings timed out',
      );
    },

    async setWorkspaceSetting(
      scope: 'workspace' | 'user',
      key: string,
      value: unknown,
      options?: {
        mcpServerMutation?: { operation: 'set' | 'remove'; name: string };
      },
    ) {
      const client = requireClient(getClient, 'Set setting failed');
      return withActionTimeout(
        client.setWorkspaceSetting(scope, key, value, options),
        'Set setting timed out',
      );
    },

    async loadMemoryStatus(options) {
      const client = requireClient(getClient, 'Load memory failed');
      return withActionTimeout(
        client.workspaceMemory(options),
        'Load memory timed out',
      );
    },

    async readWorkspaceFile(filePath, opts) {
      const client = requireClient(getClient, 'Read workspace file failed');
      return withActionTimeout(
        client.readWorkspaceFile(filePath, opts),
        'Read workspace file timed out',
      );
    },

    async writeMemory(req) {
      const client = requireClient(getClient, 'Write memory failed');
      return withActionTimeout(
        client.writeWorkspaceMemory(req),
        'Write memory timed out',
      );
    },

    // 【補足】`async *` は非同期ジェネレーター。`yield*` で SDK のストリームをそのまま流し、
    // 呼び出し側は `for await (const chunk of ...)` で逐次受け取る。中断は AbortSignal で行うため、
    // ここでは withActionTimeout を掛けない。
    async *generateContent(prompt, opts) {
      const client = requireClient(getClient, 'Generate content failed');
      yield* client.generateWorkspaceContent(prompt, {
        signal: opts?.signal,
      });
    },

    async listAgents() {
      const client = requireClient(getClient, 'List agents failed');
      return withActionTimeout(
        client.listWorkspaceAgents(),
        'List agents timed out',
      );
    },

    async getAgent(agentType, scope) {
      const client = requireClient(getClient, 'Get agent failed');
      return withActionTimeout(
        client.getWorkspaceAgent(agentType, scope ? { scope } : {}),
        'Get agent timed out',
      );
    },

    async createAgent(req) {
      const client = requireClient(getClient, 'Create agent failed');
      return withActionTimeout(
        client.createWorkspaceAgent(req),
        'Create agent timed out',
      );
    },

    async generateAgent(description) {
      const client = requireClient(getClient, 'Generate agent failed');
      return withActionTimeout(
        client.generateWorkspaceAgent(description),
        'Generate agent timed out',
        AGENT_GENERATE_TIMEOUT_MS,
      );
    },

    async deleteAgent(agentType, scope) {
      const client = requireClient(getClient, 'Delete agent failed');
      return withActionTimeout(
        client.deleteWorkspaceAgent(agentType, scope ? { scope } : {}),
        'Delete agent timed out',
      );
    },

    // These routes stay native REST until the ACP route table supports them.
    // これらのルートは、ACP のルート表が対応するまでネイティブ REST のままにする。
    // 【補足】REST 応答は検証されていない JSON なので、配列かどうか・要素が文字列かどうかを
    // 実行時に確認してから返す（`(match): match is string => ...` は filter 用の型ガード）。
    async globWorkspace(pattern, opts) {
      requireClient(getClient, 'Glob workspace failed');
      const url = createDaemonRequestUrl(baseUrl, '/glob');
      url.searchParams.set('pattern', pattern);
      if (opts?.maxResults !== undefined) {
        url.searchParams.set('maxResults', String(opts.maxResults));
      }
      if (opts?.includeIgnored !== undefined) {
        url.searchParams.set('includeIgnored', opts.includeIgnored ? '1' : '0');
      }
      if (opts?.cwd !== undefined) {
        url.searchParams.set('cwd', opts.cwd);
      }
      const res = await withActionTimeout(
        requestRest(url, {
          headers: createDaemonHeaders(token),
        }),
        'Glob workspace timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, 'GET /glob'));
      }
      const data = (await res.json()) as { matches?: unknown[] };
      return {
        matches: Array.isArray(data.matches)
          ? data.matches.filter(
              (match): match is string => typeof match === 'string',
            )
          : [],
      };
    },

    async loadProviders(workspaceCwd) {
      const client = requireClient(getClient, 'Load providers failed');
      const cwd = getWorkspaceCwd();
      return withActionTimeout(
        workspaceCwd && workspaceCwd !== cwd
          ? client.workspaceByCwd(workspaceCwd).workspaceProviders()
          : client.workspaceProviders(),
        'Load providers timed out',
      );
    },

    async readFileBytes(filePath, opts) {
      const client = requireClient(getClient, 'Read file bytes failed');
      return withActionTimeout(
        client.readWorkspaceFileBytes(filePath, opts ?? {}),
        'Read file bytes timed out',
      );
    },

    async writeFile(req) {
      const client = requireClient(getClient, 'Write file failed');
      return withActionTimeout(
        client.writeWorkspaceFile(req),
        'Write file timed out',
      );
    },

    async editFile(req) {
      const client = requireClient(getClient, 'Edit file failed');
      return withActionTimeout(
        client.editWorkspaceFile(req),
        'Edit file timed out',
      );
    },

    // 【補足】ファイル情報の取得とディレクトリ一覧も、上記と同じく生の REST（GET /stat, GET /list）。
    async stat(filePath) {
      requireClient(getClient, 'Stat file failed');
      const url = createDaemonRequestUrl(baseUrl, '/stat');
      url.searchParams.set('path', filePath);
      const res = await withActionTimeout(
        requestRest(url, {
          headers: createDaemonHeaders(token),
        }),
        'Stat file timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, 'GET /stat'));
      }
      return (await res.json()) as DaemonFileStat;
    },

    async listDirectory(dirPath) {
      requireClient(getClient, 'List directory failed');
      const url = createDaemonRequestUrl(baseUrl, '/list');
      url.searchParams.set('path', dirPath);
      const res = await withActionTimeout(
        requestRest(url, {
          headers: createDaemonHeaders(token),
        }),
        'List directory timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, 'GET /list'));
      }
      return (await res.json()) as DaemonDirectoryListing;
    },

    // A workspaceId selects that workspace's cron file; omitting it selects
    // the primary workspace. These routes require native REST.
    // workspaceId を指定するとそのワークスペースの cron ファイルを選び、省略すると
    // プライマリワークスペースを選ぶ。これらのルートはネイティブ REST が必要。
    // 【補足】定期実行タスク（scheduled tasks）の CRUD と即時実行。作成・実行の失敗時は
    // ステータスと本文を持つ DaemonHttpError を投げ、呼び出し側がエラー種別で分岐できるようにしている
    // （res.clone() で本文を 2 回読めるようにしている）。
    async listScheduledTasks(workspaceId) {
      requireClient(getClient, 'List scheduled tasks failed');
      const path = scheduledTasksPath(workspaceId);
      const url = createDaemonRequestUrl(baseUrl, path);
      const res = await withActionTimeout(
        requestRest(url, {
          headers: createDaemonHeaders(token),
        }),
        'List scheduled tasks timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, `GET ${path}`));
      }
      const data = (await res.json()) as { tasks?: DaemonScheduledTask[] };
      return Array.isArray(data.tasks) ? data.tasks : [];
    },

    async createScheduledTask(req, workspaceId) {
      requireClient(getClient, 'Create scheduled task failed');
      const path = scheduledTasksPath(workspaceId);
      const url = createDaemonRequestUrl(baseUrl, path);
      const res = await withActionTimeout(
        requestRest(url, {
          method: 'POST',
          headers: createDaemonJsonHeaders(token),
          body: JSON.stringify(req),
        }),
        'Create scheduled task timed out',
      );
      if (!res.ok) {
        const body = (await res
          .clone()
          .json()
          .catch(() => undefined)) as unknown;
        throw new DaemonHttpError(
          res.status,
          body,
          await readDaemonError(res, `POST ${path}`),
        );
      }
      return (await res.json()) as DaemonScheduledTask;
    },

    // 【補足】expectedSessionId（タスクの所有セッション）による選択を daemon が安全に扱えるかを
    // 事前確認する。更新・実行・削除の前にも同じ確認を行う（requireScheduledOwnerSelection）。
    async assertScheduledTaskOwnerSelection(expectedSessionId) {
      await requireScheduledOwnerSelection(
        requireClient(getClient, 'Scheduled task owner selection failed'),
        expectedSessionId,
      );
    },

    async updateScheduledTask(id, patch, workspaceId, expectedSessionId) {
      await requireScheduledOwnerSelection(
        requireClient(getClient, 'Update scheduled task failed'),
        expectedSessionId,
      );
      const path = scheduledTasksPath(
        workspaceId,
        `/${encodeURIComponent(id)}`,
        expectedSessionId,
      );
      const url = createDaemonRequestUrl(baseUrl, path);
      const res = await withActionTimeout(
        requestRest(url, {
          method: 'PATCH',
          headers: createDaemonJsonHeaders(token),
          body: JSON.stringify(patch),
        }),
        'Update scheduled task timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, `PATCH ${path}`));
      }
      return (await res.json()) as DaemonScheduledTask;
    },

    async runScheduledTask(id, workspaceId, expectedSessionId) {
      await requireScheduledOwnerSelection(
        requireClient(getClient, 'Run scheduled task failed'),
        expectedSessionId,
      );
      const path = scheduledTasksPath(
        workspaceId,
        `/${encodeURIComponent(id)}/run`,
        expectedSessionId,
      );
      const url = createDaemonRequestUrl(baseUrl, path);
      const res = await withActionTimeout(
        requestRest(url, {
          method: 'POST',
          headers: createDaemonJsonHeaders(token),
        }),
        'Run scheduled task timed out',
      );
      if (!res.ok) {
        const body = (await res
          .clone()
          .json()
          .catch(() => undefined)) as unknown;
        throw new DaemonHttpError(
          res.status,
          body,
          await readDaemonError(res, `POST ${path}`),
        );
      }
      return (await res.json()) as DaemonScheduledTask;
    },

    async deleteScheduledTask(id, workspaceId, expectedSessionId) {
      await requireScheduledOwnerSelection(
        requireClient(getClient, 'Delete scheduled task failed'),
        expectedSessionId,
      );
      const path = scheduledTasksPath(
        workspaceId,
        `/${encodeURIComponent(id)}`,
        expectedSessionId,
      );
      const url = createDaemonRequestUrl(baseUrl, path);
      const res = await withActionTimeout(
        requestRest(url, {
          method: 'DELETE',
          headers: createDaemonHeaders(token),
        }),
        'Delete scheduled task timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, `DELETE ${path}`));
      }
    },

    // `/autofix-pr` watches: REST-only and read-only, routed like the
    // scheduled tasks (primary unqualified, others by workspace id).
    // `/autofix-pr` の監視一覧: REST 専用かつ読み取り専用で、定期実行タスクと同じ経路で振り分ける
    // （プライマリはワークスペース指定なし、他はワークスペース ID 指定）。
    // 【補足】応答の各フィールドを型チェックし、不正なものは既定値に置き換えるか省略する。
    async listAutofixPrWatches(workspaceId) {
      requireClient(getClient, 'List autofix-pr watches failed');
      const path = workspaceId
        ? `/workspaces/${encodeURIComponent(workspaceId)}/autofix-pr/watches`
        : '/autofix-pr/watches';
      const url = createDaemonRequestUrl(baseUrl, path);
      const res = await withActionTimeout(
        requestRest(url, {
          headers: createDaemonHeaders(token),
        }),
        'List autofix-pr watches timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, `GET ${path}`));
      }
      const data = (await res.json()) as Partial<DaemonAutofixPrWatchList>;
      return {
        available: data.available === true,
        ...(typeof data.root === 'string' ? { root: data.root } : {}),
        ...(typeof data.now === 'string' ? { now: data.now } : {}),
        watches: Array.isArray(data.watches) ? data.watches : [],
        ...(Array.isArray(data.unreadable)
          ? { unreadable: data.unreadable }
          : {}),
      };
    },

    // 【補足】入力履歴（プロンプト / シェルコマンド）の取得。HTTP の条件付きリクエストを使い、
    // ifNoneMatch（前回の ETag）を If-None-Match ヘッダーで送る。変更が無ければ daemon は 304 を返し、
    // { notModified: true } として呼び出し側のキャッシュをそのまま使わせる（通信量の削減）。
    async loadInputHistory({ kind, limit, workspaceId, ifNoneMatch }) {
      requireClient(getClient, 'Load input history failed');
      const path = workspaceId
        ? `/workspaces/${encodeURIComponent(workspaceId)}/input-history`
        : '/workspace/input-history';
      const url = createDaemonRequestUrl(baseUrl, path);
      url.searchParams.set('kind', kind);
      if (limit !== undefined) {
        url.searchParams.set('limit', String(limit));
      }
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      if (ifNoneMatch) headers['If-None-Match'] = ifNoneMatch;
      const res = await withActionTimeout(
        requestRest(url, { headers }),
        'Load input history timed out',
      );
      if (res.status === 304) {
        return { notModified: true };
      }
      if (!res.ok) {
        throw new Error(await readDaemonError(res, `GET ${path}`));
      }
      const data = (await res.json()) as {
        kind?: unknown;
        entries?: unknown;
        revision?: unknown;
      };
      const resolvedKind: DaemonInputHistoryKind =
        data.kind === 'shell' ? 'shell' : kind;
      return {
        notModified: false,
        kind: resolvedKind,
        entries: Array.isArray(data.entries)
          ? data.entries.filter(
              (item): item is string => typeof item === 'string',
            )
          : [],
        revision: typeof data.revision === 'string' ? data.revision : '',
      };
    },

    async recordInputHistory({ kind, entry, workspaceId }) {
      requireClient(getClient, 'Record input history failed');
      const path = workspaceId
        ? `/workspaces/${encodeURIComponent(workspaceId)}/input-history`
        : '/workspace/input-history';
      const url = createDaemonRequestUrl(baseUrl, path);
      const res = await withActionTimeout(
        requestRest(url, {
          method: 'POST',
          headers: createDaemonJsonHeaders(token),
          body: JSON.stringify({ kind, entry }),
        }),
        'Record input history timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, `POST ${path}`));
      }
    },

    // Goals. `GET /goals` is REST-only (like /scheduled-tasks) and not on the
    // DaemonClient transport; the clear path reuses the existing per-session
    // route so a page-level clear and a `/goal clear` in chat take the same
    // code path in the daemon. With a `workspaceId` the listing targets that
    // workspace's qualified route; without one it hits the primary surface.
    // ゴール（goal）。`GET /goals` は（/scheduled-tasks と同様に）REST 専用で、DaemonClient の
    // 通信層には無い。クリアの経路は既存のセッション単位のルートを再利用するので、ページからの
    // クリアとチャットでの `/goal clear` は daemon 内で同じコードパスを通る。`workspaceId` があれば
    // 一覧はそのワークスペースの修飾付きルートを、無ければプライマリの窓口を対象にする。
    // 【補足】形式検証（hasGoalSnapshot）で捨てた件数は、daemon 側が報告した droppedCount に加算して返す。
    async listGoals(workspaceId) {
      requireClient(getClient, 'List goals failed');
      const path = workspaceId
        ? `/workspaces/${encodeURIComponent(workspaceId)}/goals`
        : '/goals';
      const url = createDaemonRequestUrl(baseUrl, path);
      const res = await withActionTimeout(
        requestRest(url, {
          headers: createDaemonHeaders(token),
        }),
        'List goals timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, `GET ${path}`));
      }
      const data = (await res.json()) as {
        goals?: unknown[];
        droppedCount?: number;
      };
      const rawGoals = Array.isArray(data.goals) ? data.goals : [];
      const goals = rawGoals.filter(hasGoalSnapshot);
      const droppedCount =
        typeof data.droppedCount === 'number' && data.droppedCount > 0
          ? data.droppedCount
          : 0;
      return {
        goals,
        droppedCount: droppedCount + rawGoals.length - goals.length,
      };
    },

    async clearGoal(sessionId) {
      requireClient(getClient, 'Clear goal failed');
      const url = createDaemonRequestUrl(
        baseUrl,
        `/session/${encodeURIComponent(sessionId)}/goal/clear`,
      );
      const res = await withActionTimeout(
        requestRest(url, {
          method: 'POST',
          headers: createDaemonJsonHeaders(token),
          body: '{}',
        }),
        'Clear goal timed out',
      );
      if (!res.ok) {
        throw new Error(
          await readDaemonError(res, `POST /session/${sessionId}/goal/clear`),
        );
      }
      return (await res.json()) as { cleared: boolean };
    },

    async controlGoal(sessionId: string, request: GoalControlRequest) {
      requireClient(getClient, 'Control goal failed');
      const path = `/session/${encodeURIComponent(sessionId)}/goal`;
      const url = createDaemonRequestUrl(baseUrl, path);
      const res = await withActionTimeout(
        requestRest(url, {
          method: 'POST',
          headers: createDaemonJsonHeaders(token),
          body: JSON.stringify(request),
        }),
        'Control goal timed out',
      );
      if (!res.ok) {
        throw new Error(await readDaemonError(res, `POST ${path}`));
      }
      return (await res.json()) as GoalStateResponse;
    },

    async loadEnv() {
      const client = requireClient(getClient, 'Load env failed');
      return withActionTimeout(client.workspaceEnv(), 'Load env timed out');
    },

    async loadPreflight() {
      const client = requireClient(getClient, 'Load preflight failed');
      return withActionTimeout(
        client.workspacePreflight(),
        'Load preflight timed out',
      );
    },

    async initWorkspace(opts) {
      const client = requireClient(getClient, 'Init workspace failed');
      return withActionTimeout(
        client.initWorkspace(opts),
        'Init workspace timed out',
      );
    },

    async updateAgent(agentType, req, scope) {
      const client = requireClient(getClient, 'Update agent failed');
      return withActionTimeout(
        client.updateWorkspaceAgent(agentType, req, scope ? { scope } : {}),
        'Update agent timed out',
      );
    },

    // 【補足】拡張機能（extension）の操作群。clientId は操作を開始したクライアントを daemon に伝え、
    // 進行中の操作への対話応答（respondToExtensionInteraction）などを正しい相手に結び付けるため【推測】。
    // アーカイブのアップロードは SDK 定義のアップロード上限時間 + 10 秒をタイムアウトにする。
    async installExtension(params, clientId) {
      const client = requireClient(getClient, 'Install extension failed');
      return withActionTimeout(
        client.installExtension(params, clientId),
        'Install extension timed out',
      );
    },

    async installExtensionArchive(params, clientId) {
      const client = requireClient(getClient, 'Install extension failed');
      return withActionTimeout(
        client.installExtensionArchive(params, clientId),
        'Install extension timed out',
        EXTENSION_ARCHIVE_UPLOAD_TIMEOUT_MS + 10_000,
      );
    },

    async extensionOperationStatus(operationId) {
      const client = requireClient(
        getClient,
        'Load extension operation failed',
      );
      return withActionTimeout(
        client.extensionOperationStatus(operationId),
        'Load extension operation timed out',
      );
    },

    async activeExtensionOperations() {
      const client = requireClient(
        getClient,
        'Load active extension operations failed',
      );
      return withActionTimeout(
        client.activeExtensionOperations(),
        'Load active extension operations timed out',
      );
    },

    async respondToExtensionInteraction(
      operationId,
      interactionId,
      response,
      clientId,
    ) {
      const client = requireClient(
        getClient,
        'Respond to extension interaction failed',
      );
      return withActionTimeout(
        client.respondToExtensionInteraction(
          operationId,
          interactionId,
          response,
          clientId,
        ),
        'Respond to extension interaction timed out',
      );
    },

    async checkExtensionUpdates(clientId) {
      const client = requireClient(getClient, 'Check extension updates failed');
      return withActionTimeout(
        client.checkExtensionUpdates(clientId),
        'Check extension updates timed out',
      );
    },

    async refreshExtensions(clientId) {
      const client = requireClient(getClient, 'Refresh extensions failed');
      return withActionTimeout(
        client.refreshExtensions(clientId),
        'Refresh extensions timed out',
      );
    },

    async enableExtension(name, params, clientId) {
      const client = requireClient(getClient, 'Enable extension failed');
      return withActionTimeout(
        client.enableExtension(name, params, clientId),
        'Enable extension timed out',
      );
    },

    async disableExtension(name, params, clientId) {
      const client = requireClient(getClient, 'Disable extension failed');
      return withActionTimeout(
        client.disableExtension(name, params, clientId),
        'Disable extension timed out',
      );
    },

    async updateExtension(name, clientId) {
      const client = requireClient(getClient, 'Update extension failed');
      return withActionTimeout(
        client.updateExtension(name, clientId),
        'Update extension timed out',
      );
    },

    async uninstallExtension(name, clientId) {
      const client = requireClient(getClient, 'Uninstall extension failed');
      return withActionTimeout(
        client.uninstallExtension(name, clientId),
        'Uninstall extension timed out',
      );
    },

    // 【補足】OAuth デバイスフロー（別端末のブラウザでコードを入力して認証する方式）の開始・状態取得・取消。
    async startDeviceFlow(providerId) {
      const client = requireClient(getClient, 'Start device flow failed');
      return withActionTimeout(
        client.startDeviceFlow({ providerId }),
        'Start device flow timed out',
      );
    },

    async getDeviceFlow(deviceFlowId, opts) {
      const client = requireClient(getClient, 'Get device flow failed');
      return withActionTimeout(
        client.getDeviceFlow(deviceFlowId, opts),
        'Get device flow timed out',
      );
    },

    async cancelDeviceFlow(deviceFlowId) {
      const client = requireClient(getClient, 'Cancel device flow failed');
      return withActionTimeout(
        client.cancelDeviceFlow(deviceFlowId),
        'Cancel device flow timed out',
      );
    },

    // 【補足】Qwen サブスクリプション関連。activateSubscription だけは対象ワークスペースのクライアントを
    // 使い、残りは subscriptionRequest() で使い捨てクライアントを使う（上の subscriptionRequest の説明参照）。
    // `const { workspaceCwd, ...request } = options ?? {}` は分割代入 + 残余（rest）で、
    // workspaceCwd 以外のプロパティを request にまとめる。
    activateSubscription(options) {
      const { workspaceCwd, ...request } = options ?? {};
      const workspace = requireWorkspaceClient(
        getClient,
        () => workspaceCwd ?? getWorkspaceCwd(),
        'Connect Qwen Subscription failed',
      );
      return workspace.activateSubscription(request);
    },

    getSubscriptionConfig(options) {
      return subscriptionRequest((client) =>
        client.getSubscriptionConfig(options),
      );
    },
    startSubscriptionLogin() {
      return subscriptionRequest((client) => client.startSubscriptionLogin());
    },
    getSubscriptionLogin(id, options) {
      return subscriptionRequest((client) =>
        client.getSubscriptionLogin(id, options),
      );
    },
    cancelSubscriptionLogin(id) {
      return subscriptionRequest((client) =>
        client.cancelSubscriptionLogin(id),
      );
    },
    getSubscriptionUserInfo(options) {
      return subscriptionRequest((client) =>
        client.getSubscriptionUserInfo(options),
      );
    },
    getSubscriptionDefaultModel(options) {
      return subscriptionRequest((client) =>
        client.getSubscriptionDefaultModel(options),
      );
    },
    signOutSubscription() {
      return subscriptionRequest((client) => client.signOutSubscription());
    },

    async getAuthStatus() {
      const client = requireClient(getClient, 'Get auth status failed');
      return withActionTimeout(
        client.getAuthStatus(),
        'Get auth status timed out',
      );
    },

    async getAuthProviders() {
      const client = requireClient(getClient, 'Get auth providers failed');
      return withActionTimeout(
        client.getAuthProviders(),
        'Get auth providers timed out',
      );
    },

    async installAuthProvider(req) {
      const client = requireClient(getClient, 'Install auth provider failed');
      return client.installAuthProvider(req);
    },

    async deleteModel(target) {
      const client = requireClient(getClient, 'Delete model failed');
      return client.deleteModel(target);
    },

    async addWorkspace(cwd, options) {
      const client = requireClient(getClient, 'Add workspace failed');
      return withActionTimeout(
        client.addWorkspace(cwd, options),
        'Add workspace timed out',
      );
    },

    /** Applies the standard mutation timeout without retrying the POST. （標準の更新系タイムアウトを適用し、POST の再試行はしない） */
    async addScratchWorkspace() {
      const client = requireClient(getClient, 'Add scratch workspace failed');
      return withActionTimeout(
        client.addScratchWorkspace(),
        'Add scratch workspace timed out',
      );
    },

    // 【補足】Git リポジトリを clone してワークスペースを作るジョブの開始・状態取得・取消。
    // clone 自体は daemon 側の非同期ジョブで、クライアントは jobId でポーリングする【推測】。
    async startGitWorkspaceClone(input) {
      const client = requireClient(
        getClient,
        'Start git workspace clone failed',
      );
      return withActionTimeout(
        client.startGitWorkspaceClone(input),
        'Start git workspace clone timed out',
      );
    },

    async getGitWorkspaceCloneJob(jobId) {
      const client = requireClient(
        getClient,
        'Read git workspace clone failed',
      );
      return withActionTimeout(
        client.getGitWorkspaceCloneJob(jobId),
        'Read git workspace clone timed out',
      );
    },

    async cancelGitWorkspaceClone(jobId) {
      const client = requireClient(
        getClient,
        'Cancel git workspace clone failed',
      );
      return withActionTimeout(
        client.cancelGitWorkspaceClone(jobId),
        'Cancel git workspace clone timed out',
      );
    },

    async suggestWorkspacePaths(prefix) {
      const client = requireClient(getClient, 'Suggest workspace paths failed');
      const result = await withActionTimeout(
        client.workspacePathSuggestions(prefix),
        'Suggest workspace paths timed out',
      );
      return result as DaemonWorkspacePathSuggestions;
    },

    // 【補足】daemon が動くマシン側で OS のディレクトリ選択ダイアログを開く。ユーザーの操作を
    // 待つため 320 秒の長いタイムアウトにしている。
    async pickWorkspaceDirectory() {
      const client = requireClient(getClient, 'Open directory picker failed');
      const result = await withActionTimeout(
        client.workspaceDirectoryPicker(),
        'Open directory picker timed out',
        320_000,
      );
      return result as DaemonWorkspaceDirectoryPickerResult;
    },

    async listWorkspaceDirectories(workspaceSelector) {
      const client = requireClient(
        getClient,
        'List workspace directories failed',
      );
      return withActionTimeout(
        client.workspaceByCwd(workspaceSelector).directories(),
        'List workspace directories timed out',
      );
    },

    async addWorkspaceDirectory(workspaceSelector, path) {
      const client = requireClient(getClient, 'Add workspace directory failed');
      return withActionTimeout(
        client.workspaceByCwd(workspaceSelector).addDirectory(path),
        'Add workspace directory timed out',
      );
    },

    async removeWorkspaceDirectory(workspaceSelector, path) {
      const client = requireClient(
        getClient,
        'Remove workspace directory failed',
      );
      return withActionTimeout(
        client.workspaceByCwd(workspaceSelector).removeDirectory(path),
        'Remove workspace directory timed out',
      );
    },

    async updateWorkspace(workspaceSelector, update) {
      const client = requireClient(getClient, 'Update workspace failed');
      return withActionTimeout(
        client.updateWorkspace(workspaceSelector, update),
        'Update workspace timed out',
      );
    },

    // 【補足】options.timeoutMs === 0 はタイムアウト無しを意味し、Promise をそのまま返す。
    async removeWorkspace(workspaceId, options) {
      const client = requireClient(getClient, 'Remove workspace failed');
      const removal = client.workspaceById(workspaceId).remove(options);
      if (options?.timeoutMs === 0) return removal;
      return withActionTimeout(
        removal,
        'Remove workspace timed out',
        options?.timeoutMs,
      );
    },

    // 【補足】成果物ライブラリの一覧取得とストリーム購読。中断は AbortSignal で行うので
    // タイムアウトは掛けない（ストリームは長時間開いたままになるため）。
    async artifactLibrary(workspaceSelector, options) {
      const client = requireClient(getClient, 'Load artifact library failed');
      return client
        .workspaceByCwd(workspaceSelector)
        .artifactLibrary({ signal: options?.signal });
    },

    artifactLibraryStream(workspaceSelector, options) {
      const client = requireClient(getClient, 'Stream artifact library failed');
      return client
        .workspaceByCwd(workspaceSelector)
        .artifactLibraryStream({ signal: options?.signal });
    },
  };
}

// ── Helpers ─────────────────────────────────────────────────────────
// ── ヘルパー関数 ─────────────────────────────────────────────────

// 【補足】接続済みの DaemonClient を返す。未接続なら「<操作名>: DaemonClient is not connected」で例外。
function requireClient(
  getClient: () => DaemonClient | undefined,
  action: string,
): DaemonClient {
  const client = getClient();
  if (!client) {
    throw new Error(`${action}: DaemonClient is not connected`);
  }
  return client;
}

// 【補足】expectedSessionId が指定されたときだけ、daemon が 'scheduled_task_owner_selection'
// 機能を持つかを capabilities で確認する。古い daemon はこのクエリを無視して別のタスクを操作して
// しまう恐れがあるため、対応していなければ操作前に例外で止める。
async function requireScheduledOwnerSelection(
  client: DaemonClient,
  expectedSessionId: string | null | undefined,
): Promise<void> {
  if (expectedSessionId === undefined) return;
  const capabilities = await client.capabilities();
  if (!capabilities.features.includes('scheduled_task_owner_selection')) {
    throw new Error(
      'This daemon cannot safely select a scheduled task by owner. Upgrade it before using expectedSessionId.',
    );
  }
}

function requireWorkspaceCwd(
  getWorkspaceCwd: () => string | undefined,
): string {
  const cwd = getWorkspaceCwd();
  if (!cwd) {
    throw new Error('Daemon workspace is not connected');
  }
  return cwd;
}

// 【補足】現在の作業ディレクトリに束縛されたワークスペース用クライアント（client.workspaceByCwd）を返す。
function requireWorkspaceClient(
  getClient: () => DaemonClient | undefined,
  getWorkspaceCwd: () => string | undefined,
  action: string,
) {
  const client = requireClient(getClient, action);
  return client.workspaceByCwd(requireWorkspaceCwd(getWorkspaceCwd));
}

// Builds a scheduled-tasks REST path. With a `workspaceId` it targets that
// workspace's own cron file via the qualified route; without one it hits the
// primary surface. `suffix` appends the task id (and `/run`) for item routes.
// The aggregated view passes the primary workspace as `undefined`, so the
// primary keeps its trust-free unqualified surface while secondaries use the
// (trust-checked) qualified one; the primary still applies the server-side
// runtime trust gate.
//
// 日本語
// 定期実行タスクの REST パスを組み立てる。`workspaceId` があれば修飾付きルート経由でその
// ワークスペース自身の cron ファイルを対象にし、無ければプライマリの窓口を対象にする。`suffix` は
// 個別タスク用ルートのためにタスク ID（と `/run`）を付け足す。集約ビューはプライマリワークスペースを
// `undefined` として渡すので、プライマリは信頼チェック不要の修飾なしの窓口を使い続け、セカンダリは
// （信頼チェック付きの）修飾付きの窓口を使う。プライマリでもサーバー側のランタイム信頼ゲートは適用される。
// 【補足】expectedSessionId が undefined でなければクエリ文字列に付ける（null は空文字として送る）。
function scheduledTasksPath(
  workspaceId?: string,
  suffix = '',
  expectedSessionId?: string | null,
): string {
  const path = workspaceId
    ? `/workspaces/${encodeURIComponent(workspaceId)}/scheduled-tasks${suffix}`
    : `/scheduled-tasks${suffix}`;
  if (expectedSessionId === undefined) return path;
  const query = new URLSearchParams({
    expectedSessionId: expectedSessionId ?? '',
  });
  return `${path}?${query.toString()}`;
}

// 【補足】トークンがあれば Bearer 認証ヘッダーを付けた HTTP ヘッダーを作る。
function createDaemonHeaders(token: string | undefined): HeadersInit {
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

// Same as createDaemonHeaders but with a JSON content-type, for the
// POST/PATCH scheduled-task writes that carry a body.
// createDaemonHeaders と同じだが JSON の Content-Type 付き。本文を持つ定期実行タスクの
// POST/PATCH 書き込みなどで使う。
function createDaemonJsonHeaders(token: string | undefined): HeadersInit {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

// 【補足】baseUrl（末尾スラッシュ除去済み）とパスを連結して URL を作る。baseUrl が相対パス
// （例: '/daemon'）でも解決できるよう、ブラウザでは現在のオリジン、非ブラウザ（テスト等）では
// http://localhost を基準にする。
function createDaemonRequestUrl(baseUrl: string, path: string): URL {
  const normalizedBaseUrl = stripTrailingSlashes(baseUrl);
  const fallbackBase =
    typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  return new URL(`${normalizedBaseUrl}${path}`, fallbackBase);
}

// 【補足】createDaemonRequestUrl の逆変換。完全な URL から baseUrl のパス部分（接頭辞）を取り除き、
// daemon 内のルートパス + クエリ文字列（例: '/glob?pattern=...'）を返す。requestRest() が使う。
function daemonRoutePath(url: URL, baseUrl: string): string {
  const fallbackBase =
    typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  const prefix = baseUrl
    ? new URL(stripTrailingSlashes(baseUrl), fallbackBase).pathname.replace(
        /\/+$/,
        '',
      )
    : '';
  return `${url.pathname.slice(prefix.length)}${url.search}`;
}

// 【補足】末尾の '/'（0x2f）をすべて取り除く。正規表現を使わずループで処理している
// （長い入力での正規表現のバックトラックを避けるため【推測】）。
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end--;
  return end === value.length ? value : value.slice(0, end);
}

// 【補足】エラー応答の本文（JSON の error または message）から人が読めるメッセージを作る。
// 本文が JSON でない・該当フィールドが無い場合は「<fallback>: HTTP <ステータス>」にする。
async function readDaemonError(
  res: Response,
  fallback: string,
): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown; message?: unknown };
    const message =
      typeof data.error === 'string'
        ? data.error
        : typeof data.message === 'string'
          ? data.message
          : undefined;
    return message
      ? `${fallback}: ${message}`
      : `${fallback}: HTTP ${res.status}`;
  } catch {
    return `${fallback}: HTTP ${res.status}`;
  }
}
