// 【補足】このファイルの役割: チャットのトランスクリプト内に表示される「MCP サーバー管理パネル」
// （CLI の `/mcp` 相当の TUI 風 UI）。MCP（Model Context Protocol: 外部ツールを LLM に提供する規格）
// サーバーの一覧・状態表示、再接続・承認・有効/無効・OAuth 認証などの操作、ツール一覧とスキーマ表示を行う。
// - メッセージ本文は「センチネル文字列 + JSON」形式で保存され、daemon-status-cards.tsx が
//   parseMcpStatusMessage() で判定・復元してこのコンポーネントを描く。型 SerializedMcpStatusMessage は
//   App.tsx や components/mcp/McpManagerPage.tsx からも参照される。
// - 操作はデーモン SDK の useMcp() フック（manageServer / restartServer / reload / loadTools 等）経由。
// - 画面遷移は step（'servers' → 'server' → 'tools' → 'tool'、認証時は 'oauth'）で管理し、
//   キーボード（↑↓/Enter/Esc）でも操作できる。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonWorkspaceActions,
  DaemonWorkspaceMcpServerStatus,
  DaemonWorkspaceMcpToolStatus,
  DaemonWorkspaceMcpToolsStatus,
  DaemonWorkspaceMcpResourcesStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useMcp } from '@qwen-code/web-shell/daemon-react-sdk';
import { useDelayedGlobalKeyDown } from '../../hooks/useDelayedGlobalKeyDown';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { createSentinelSerializer } from '../../utils/sentinelMessage';
import styles from './McpStatusMessage.module.css';
// 【補足】ACTIVE_EVENT: 複数の MCP パネルが同時に開かないよう、window 上で「このパネルが開いた」ことを
// 知らせ合うカスタムイベント名。VISIBLE_TOOLS_COUNT: ツール一覧で一度に表示する行数（仮想スクロール）。
const ACTIVE_EVENT = 'web-shell:mcp-panel-active';
const VISIBLE_TOOLS_COUNT = 10;

// 【補足】loadMcpStatus() の戻り値（Promise）の中身の型を取り出す。ReturnType で関数の戻り値型を、
// Awaited で Promise を剥がした型を得る TypeScript のユーティリティ型（Java には直接の相当物は無い）。
type DaemonWorkspaceMcpStatus = Awaited<
  ReturnType<DaemonWorkspaceActions['loadMcpStatus']>
>;

// 【補足】パネルの画面状態。servers=サーバー一覧、server=サーバー詳細と操作、oauth=OAuth 認証の進行表示、
// tools=ツール一覧、tool=ツール詳細。
type McpPanelStep = 'servers' | 'server' | 'oauth' | 'tools' | 'tool';

type McpServerAction = {
  id:
    | 'view-tools'
    | 'approve'
    | 'reconnect'
    | 'enable'
    | 'disable'
    | 'authenticate'
    | 'clear-auth';
  label: string;
  disabled?: boolean;
};

type McpPanelActiveEvent = CustomEvent<{ id: string; active: boolean }>;

// 【補足】トランスクリプトに保存されるパネルの初期データ（MCP 状態のスナップショット）。
interface SerializedMcpStatusMessage {
  status: DaemonWorkspaceMcpStatus;
  toolsByServer: Record<string, DaemonWorkspaceMcpToolsStatus>;
  /**
   * Per-server MCP resources, preloaded alongside tools so the dialog can
   * browse them offline. Keyed by server name. Optional because messages
   * serialized by older clients omit it — consumers must read defensively
   * (`?? {}`), and the optional type forces that at compile time.
   *
   * 日本語
   * サーバーごとの MCP リソース。ダイアログがオフラインでも閲覧できるよう、ツールと一緒に事前読み込み
   * される。キーはサーバー名。古いクライアントがシリアライズしたメッセージには含まれないため省略可能に
   * している — 利用側は防御的に（`?? {}` で）読む必要があり、省略可能な型にすることでそれを
   * コンパイル時に強制している。
   */
  resourcesByServer?: Record<string, DaemonWorkspaceMcpResourcesStatus>;
  showDescriptions: boolean;
  showSchema: boolean;
  showTips: boolean;
}

// 【補足】'web-shell:mcp-status:v1:' という接頭辞（センチネル）+ JSON で、メッセージ文字列と
// オブジェクトを相互変換する関数ペアを作る（utils/sentinelMessage.ts）。分割代入で別名を付けて受け取っている。
const {
  serialize: serializeMcpStatusMessage,
  parse: parseRawMcpStatusMessage,
} = createSentinelSerializer<SerializedMcpStatusMessage>(
  'web-shell:mcp-status:v1:',
);

// 【補足】センチネル付きの文字列でなければ、または status が欠けていれば null（MCP パネルではない）。
function parseMcpStatusMessage(
  content: string,
): SerializedMcpStatusMessage | null {
  const parsed = parseRawMcpStatusMessage(content);
  if (!parsed || !parsed.status) return null;
  return parsed;
}

export {
  serializeMcpStatusMessage,
  parseMcpStatusMessage,
  type SerializedMcpStatusMessage,
};

// 【補足】サーバーの状態を「アイコン・文言・CSS クラス」に変換する。判定は優先順位順:
// 無効化 > 承認待ち > 拒否 > 認証中 > 認証失敗 > 要認証 > 接続状態（connected/connecting/disconnected）。
function statusDisplay(
  server: DaemonWorkspaceMcpServerStatus,
  t: ReturnType<typeof useI18n>['t'],
): { icon: string; text: string; className: string } {
  if (server.disabled) {
    return {
      icon: '✗',
      text: t('mcp.status.disabled'),
      className: styles.error,
    };
  }
  if (server.approvalState === 'pending') {
    return {
      icon: '!',
      text: t('mcp.status.needsApproval'),
      className: styles.warning,
    };
  }
  if (server.approvalState === 'rejected') {
    return {
      icon: '✗',
      text: t('mcp.status.rejected'),
      className: styles.warning,
    };
  }
  if (server.authenticationState === 'pending') {
    return {
      icon: '🔄',
      text: t('mcp.status.authenticating'),
      className: styles.warning,
    };
  }
  if (server.authenticationState === 'failed') {
    return {
      icon: '✗',
      text: t('mcp.status.authenticationFailed'),
      className: styles.error,
    };
  }
  if (server.requiresAuth && server.authenticationState !== 'succeeded') {
    return {
      icon: '!',
      text: t('mcp.status.needsAuthentication'),
      className: styles.warning,
    };
  }
  switch (server.mcpStatus) {
    case 'connected':
      return {
        icon: '✓',
        text: t('mcp.status.connected'),
        className: styles.success,
      };
    case 'connecting':
      return {
        icon: '🔄',
        text: t('mcp.status.starting'),
        className: styles.warning,
      };
    case 'disconnected':
    default:
      return {
        icon: '🔴',
        text: t('mcp.status.disconnectedTitle'),
        className: styles.error,
      };
  }
}

// 【補足】ツールの入力スキーマ（JSON Schema）を取り出す。形式の違いに備え、parametersJsonSchema →
// parameters → スキーマそのもの、の順に探す。
function schemaObject(
  tool: DaemonWorkspaceMcpToolStatus,
): Record<string, unknown> | null {
  const schema = tool.schema as
    | {
        parametersJsonSchema?: unknown;
        parameters?: unknown;
      }
    | undefined;
  const content = schema?.parametersJsonSchema ?? schema?.parameters ?? schema;
  return content && typeof content === 'object'
    ? (content as Record<string, unknown>)
    : null;
}

function schemaContent(tool: DaemonWorkspaceMcpToolStatus): string {
  const schema = schemaObject(tool);
  return schema ? JSON.stringify(schema, null, 2) : '';
}

function serverGroupLabel(
  server: DaemonWorkspaceMcpServerStatus,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return server.extensionName ? t('mcp.extensionMcp') : t('mcp.userMcp');
}

// 【補足】サーバー設定の出所（プロジェクトの .mcp.json / ワークスペース設定 / 拡張機能 / ユーザー設定）
// を表示用ラベルにする。configOrigin が無い古いデーモン向けに、旧フィールド source も見る。
function sourceLabel(
  server: DaemonWorkspaceMcpServerStatus,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const legacySource = (server as { source?: string }).source;
  if (
    server.configOrigin === 'project_mcp_json' ||
    (legacySource === 'project' && server.removable === false)
  ) {
    return t('mcp.source.project');
  }
  if (
    server.configOrigin === 'workspace_settings' ||
    legacySource === 'workspace' ||
    legacySource === 'project'
  ) {
    return t('mcp.source.workspace');
  }
  if (server.configOrigin === 'extension' || server.extensionName) {
    return t('mcp.source.extension');
  }
  return t('mcp.source.user');
}

// 【補足】接続方式に応じた接続先の表示。httpUrl → Streamable HTTP、url → SSE、command → stdio（子プロセス起動）。
function formatServerCommand(
  server: DaemonWorkspaceMcpServerStatus,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const config = server.config;
  if (config?.httpUrl) return `${config.httpUrl} (http)`;
  if (config?.url) return `${config.url} (sse)`;
  if (config?.command) {
    const args = config.args?.join(' ') ?? '';
    return `${config.command} ${args} (stdio)`.trim();
  }
  return server.transport ? `(${server.transport})` : t('mcp.status.unknown');
}

// 【補足】MCP ツールのアノテーション（destructiveHint=破壊的、readOnlyHint=読み取り専用、openWorldHint=外部に
// 作用、idempotentHint=冪等）を表示用ラベルに変換する。
function toolAnnotationText(
  tool: DaemonWorkspaceMcpToolStatus,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const annotations = tool.annotations ?? {};
  const labels: string[] = [];
  if (annotations['destructiveHint'])
    labels.push(t('mcp.annotation.destructive'));
  if (annotations['readOnlyHint']) labels.push(t('mcp.annotation.readOnly'));
  if (annotations['openWorldHint']) labels.push(t('mcp.annotation.openWorld'));
  if (annotations['idempotentHint'])
    labels.push(t('mcp.annotation.idempotent'));
  return labels.join(', ');
}

function dispatchActive(id: string, active: boolean): void {
  window.dispatchEvent(
    new CustomEvent(ACTIVE_EVENT, { detail: { id, active } }),
  );
}

// 【補足】OAuth 認証画面に表示するテキスト（サーバー名・開始メッセージ・認証 URL 等の詳細）を組み立てる。
function oauthAuthMessage(
  serverName: string,
  t: ReturnType<typeof useI18n>['t'],
  detail?: string,
): string {
  return [
    `${t('mcp.oauth.server')}: ${serverName}`,
    '',
    t('mcp.oauth.starting', { name: serverName }),
    ...(detail ? ['', detail] : []),
  ].join('\n');
}

function requiredMarker(required: boolean, t: ReturnType<typeof useI18n>['t']) {
  return required ? t('mcp.required') : '';
}

// 【補足】ツールのパラメーター一覧を「• 名前(必須): 型 - 説明」の形式で描く。properties が無いスキーマは
// JSON をそのまま整形表示する。
function schemaSummary(
  tool: DaemonWorkspaceMcpToolStatus,
  t: ReturnType<typeof useI18n>['t'],
) {
  const schema = schemaObject(tool);
  const properties = schema?.['properties'];
  const required = Array.isArray(schema?.['required'])
    ? new Set(
        schema['required'].filter(
          (name): name is string => typeof name === 'string',
        ),
      )
    : new Set<string>();

  if (!properties || typeof properties !== 'object') {
    const raw = schemaContent(tool);
    return raw ? <pre className={styles.schema}>{raw}</pre> : null;
  }

  const entries = Object.entries(properties as Record<string, unknown>);
  if (entries.length === 0) return null;

  return (
    <div className={styles.parameters}>
      <div className={styles.sectionTitle}>{t('mcp.parameters')}</div>
      {entries.map(([name, param]) => {
        const details =
          param && typeof param === 'object'
            ? (param as Record<string, unknown>)
            : {};
        const type =
          typeof details['type'] === 'string' ? details['type'] : 'any';
        const description =
          typeof details['description'] === 'string'
            ? details['description']
            : '';
        return (
          <div key={name} className={styles.parameterRow}>
            {`• ${name}${requiredMarker(required.has(name), t)}: ${type}${
              description ? ` - ${description}` : ''
            }`}
          </div>
        );
      })}
    </div>
  );
}

// 【補足】パネル本体。message（保存時点のスナップショット）を初期値として localStatus / localToolsByServer に
// コピーし、操作後の再取得結果でローカル状態を更新していく（保存済みメッセージ自体は書き換えない）。
export function McpStatusMessage({
  message,
}: {
  message: SerializedMcpStatusMessage;
}) {
  const { t } = useI18n();
  const mcp = useMcp({ autoLoad: false });
  const [localStatus, setLocalStatus] = useState(message.status);
  const [localToolsByServer, setLocalToolsByServer] = useState(
    message.toolsByServer,
  );
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 【補足】パネルごとの一意 ID（ACTIVE_EVENT で自分自身の通知かどうかを区別するため）。
  const panelIdRef = useRef(`mcp-${Math.random().toString(36).slice(2)}`);
  const [isOpen, setIsOpen] = useState(true);
  const [step, setStep] = useState<McpPanelStep>('servers');
  const [selectedServerIndex, setSelectedServerIndex] = useState(0);
  const [selectedServerActionIndex, setSelectedServerActionIndex] = useState(0);
  const [selectedToolIndex, setSelectedToolIndex] = useState(0);
  const servers = useMemo(
    () => localStatus.servers ?? [],
    [localStatus.servers],
  );
  const selectedServer = servers[selectedServerIndex] ?? null;
  const selectedTools = useMemo(
    () =>
      selectedServer
        ? (localToolsByServer[selectedServer.name]?.tools ?? [])
        : [],
    [selectedServer, localToolsByServer],
  );
  const selectedTool = selectedTools[selectedToolIndex] ?? null;
  // 【補足】ツール一覧の表示開始位置。選択行が常に表示範囲（VISIBLE_TOOLS_COUNT 行）の末尾以内に
  // 収まるよう、選択に追従してずらす。
  const toolScrollOffset = useMemo(() => {
    if (selectedTools.length <= VISIBLE_TOOLS_COUNT) return 0;
    if (selectedToolIndex < VISIBLE_TOOLS_COUNT - 1) return 0;
    return Math.min(
      selectedToolIndex - VISIBLE_TOOLS_COUNT + 1,
      selectedTools.length - VISIBLE_TOOLS_COUNT,
    );
  }, [selectedToolIndex, selectedTools.length]);
  const visibleTools = useMemo(
    () =>
      selectedTools.slice(
        toolScrollOffset,
        toolScrollOffset + VISIBLE_TOOLS_COUNT,
      ),
    [selectedTools, toolScrollOffset],
  );
  const connectingCount = servers.filter(
    (server) => !server.disabled && server.mcpStatus === 'connecting',
  ).length;

  // 【補足】サーバーを「ユーザー MCP」「拡張機能 MCP」のグループに分ける（出現順を保つ）。
  const groupedServers = useMemo(() => {
    const groups: Array<{
      label: string;
      servers: DaemonWorkspaceMcpServerStatus[];
    }> = [];
    for (const server of servers) {
      const label = serverGroupLabel(server, t);
      const group = groups.find((candidate) => candidate.label === label);
      if (group) {
        group.servers.push(server);
      } else {
        groups.push({ label, servers: [server] });
      }
    }
    return groups;
  }, [servers, t]);

  // 【補足】名前列の幅（ch 単位＝文字幅）。最長の名前 + 2 を上限付きで使い、列を揃える。
  const serverNameWidth = useMemo(() => {
    if (servers.length === 0) return 20;
    return Math.min(
      Math.max(...servers.map((server) => server.name.length)) + 2,
      35,
    );
  }, [servers]);

  const toolNameWidth = useMemo(() => {
    if (selectedTools.length === 0) return 30;
    return Math.min(
      Math.max(...selectedTools.map((tool) => tool.name.length)) + 2,
      50,
    );
  }, [selectedTools]);

  // 【補足】選択中サーバーで実行可能な操作の一覧を状態に応じて組み立てる。
  // - ツールがあればツール表示、切断中なら再接続、承認待ちなら承認。
  // - 拡張機能が管理するサーバーは（無効化済みでない限り）有効/無効を切り替えられない。
  // - OAuth トークンがあれば再認証とトークン消去、無ければ認証。
  const serverActions = useMemo<McpServerAction[]>(() => {
    if (!selectedServer) return [];
    const actions: McpServerAction[] = [];
    const awaitingApproval = Boolean(selectedServer.approvalState);
    if (
      !selectedServer.disabled &&
      !awaitingApproval &&
      selectedTools.length > 0
    ) {
      actions.push({ id: 'view-tools', label: t('mcp.action.tools') });
    }
    if (
      !selectedServer.disabled &&
      !awaitingApproval &&
      selectedServer.mcpStatus === 'disconnected'
    ) {
      actions.push({ id: 'reconnect', label: t('mcp.action.reconnect') });
    }
    if (!selectedServer.disabled && awaitingApproval) {
      actions.push({ id: 'approve', label: t('mcp.action.approve') });
    }
    const extensionManaged =
      selectedServer.configOrigin === 'extension' ||
      selectedServer.source === 'extension' ||
      Boolean(selectedServer.extensionName);
    if (!extensionManaged || selectedServer.disabled) {
      actions.push({
        id: selectedServer.disabled ? 'enable' : 'disable',
        label: selectedServer.disabled
          ? t('mcp.action.enable')
          : t('mcp.action.disable'),
      });
    }
    if (!selectedServer.disabled && !awaitingApproval) {
      actions.push({
        id: 'authenticate',
        label: selectedServer.hasOAuthTokens
          ? t('mcp.action.reauth')
          : t('mcp.action.auth'),
      });
      if (selectedServer.hasOAuthTokens) {
        actions.push({
          id: 'clear-auth',
          label: t('mcp.action.clearAuth'),
        });
      }
    }
    return actions;
  }, [selectedServer, selectedTools.length, t]);

  // 【補足】操作後に最新状態を取り直す処理。
  // 1. ensureRuntime() でデーモン側のランタイム（エージェント実行環境）を起動させる。
  // 2. 最大 81 回（1.5 秒間隔、約 2 分）runtimeStatus() をポーリングし、MCP 機能が ready かつ
  //    runtimeEpoch（ランタイムの世代番号。再起動ごとに変わる）が一致したら reload() で状態を取得する。
  //    状態が 'live' 由来で同じ世代なら採用。MCP 機能が error ならすぐ例外。
  // 3. 選択中サーバーが承認待ちでなければツール一覧も取り直し、世代が食い違えばタイムアウト扱いにする。
  // 世代を照合するのは、途中でランタイムが再起動した場合に古い世代の結果を混ぜないため。
  const reloadSelectedServer = useCallback(async () => {
    let nextStatus: DaemonWorkspaceMcpStatus | undefined;
    let runtimeEpoch: number | undefined;
    await mcp.ensureRuntime();
    for (let attempt = 0; attempt < 81; attempt += 1) {
      const runtimeStatus = await mcp.runtimeStatus();
      const capability = runtimeStatus.capabilities?.mcp;
      if (capability?.state === 'error') {
        throw new Error(
          capability.error?.message ?? t('mcp.discovery.timeout'),
        );
      }
      if (
        runtimeStatus.runtimeLive &&
        capability?.state === 'ready' &&
        capability.runtimeEpoch === runtimeStatus.runtimeEpoch
      ) {
        const candidate = await mcp.reload();
        if (
          candidate?.source === 'live' &&
          candidate.runtimeEpoch === runtimeStatus.runtimeEpoch
        ) {
          nextStatus = candidate;
          runtimeEpoch = runtimeStatus.runtimeEpoch;
          break;
        }
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1_500));
    }
    if (!nextStatus || runtimeEpoch === undefined) {
      throw new Error(t('mcp.discovery.timeout'));
    }
    setLocalStatus(nextStatus);
    const nextServer =
      nextStatus.servers?.find(
        (server) => server.name === selectedServer?.name,
      ) ?? null;
    if (nextServer) {
      if (nextServer.approvalState) return;
      const nextTools = await mcp.loadTools(nextServer.name);
      if (nextTools.runtimeEpoch !== runtimeEpoch) {
        throw new Error(t('mcp.discovery.timeout'));
      }
      setLocalToolsByServer((current) => ({
        ...current,
        [nextServer.name]: nextTools,
      }));
    }
  }, [mcp, selectedServer?.name, t]);

  // 【補足】操作の実行。view-tools は画面遷移のみ。reconnect は restartServer()、それ以外は
  // manageServer(name, action.id) を呼ぶ。restartServer の結果は単一形式（restarted/reason）と複数形式
  // （entries）の 2 通りがあり（`'restarted' in result` で判別する型の絞り込み）、どれも再起動されなければ
  // スキップ理由をエラーとして表示する。その後 reloadSelectedServer() で状態を更新するが、manageServer が
  // 詳細メッセージ（認証 URL など）を返していれば、再取得の失敗は無視してそのメッセージを優先表示する。
  const runServerAction = useCallback(
    async (action: McpServerAction) => {
      if (!selectedServer || action.disabled || busy) return;
      if (action.id === 'view-tools') {
        setStep('tools');
        setSelectedToolIndex(0);
        setActionMessage(null);
        return;
      }
      setBusy(true);
      if (action.id === 'authenticate') {
        setStep('oauth');
      }
      setActionMessage(
        action.id === 'authenticate'
          ? oauthAuthMessage(selectedServer.name, t)
          : t('mcp.action.running', { action: action.label }),
      );
      try {
        let nextActionMessage: string | null = null;
        if (action.id === 'reconnect') {
          const result = await mcp.restartServer(selectedServer.name);
          if ('restarted' in result && !result.restarted) {
            throw new Error(
              t('mcp.reconnect.skipped', { reason: result.reason }),
            );
          }
          if (
            'entries' in result &&
            (result.entries.length === 0 ||
              result.entries.every((entry) => !entry.restarted))
          ) {
            throw new Error(
              t('mcp.reconnect.skipped', {
                reason:
                  result.entries
                    .map((entry) => entry.reason)
                    .filter(Boolean)
                    .join(', ') || 'not connected',
              }),
            );
          }
        } else {
          const result = await mcp.manageServer(selectedServer.name, action.id);
          const details = [
            ...(result.messages ?? []),
            ...(result.authUrl ? [result.authUrl] : []),
          ].join('\n');
          if (details) {
            nextActionMessage =
              action.id === 'authenticate'
                ? oauthAuthMessage(selectedServer.name, t, details)
                : details;
          }
        }
        try {
          await reloadSelectedServer();
        } catch (error) {
          if (!nextActionMessage) throw error;
        }
        setActionMessage(
          nextActionMessage ?? t('mcp.action.done', { action: action.label }),
        );
      } catch (err) {
        setActionMessage(
          action.id === 'authenticate'
            ? oauthAuthMessage(selectedServer.name, t, extractErrorDetail(err))
            : t('mcp.action.failed', { error: extractErrorDetail(err) }),
        );
      } finally {
        setBusy(false);
      }
    },
    [busy, mcp, reloadSelectedServer, selectedServer, t],
  );

  // 【補足】開閉状態を他のパネルへ通知する（アンマウント時は閉じたと通知）。
  useEffect(() => {
    const id = panelIdRef.current;
    dispatchActive(id, isOpen);
    return () => dispatchActive(id, false);
  }, [isOpen]);

  // 【補足】他のパネルが開いたら自分は閉じる（同時に 1 つだけ開いている状態を保つ）。
  useEffect(() => {
    const onActiveChange = (event: Event) => {
      const detail = (event as McpPanelActiveEvent).detail;
      if (detail?.active && detail.id && detail.id !== panelIdRef.current) {
        setIsOpen(false);
      }
    };
    window.addEventListener(ACTIVE_EVENT, onActiveChange);
    return () => window.removeEventListener(ACTIVE_EVENT, onActiveChange);
  }, []);

  // 【補足】キーボード操作。Esc で 1 段階戻る（一覧なら閉じる）、↑↓で選択移動、Enter で決定/実行。
  // useDelayedGlobalKeyDown は window の keydown リスナーを少し（既定 50ms）遅延して登録するフック（パネルを開いた
  // キー入力そのものに反応しないためと思われる【推測】）。入力欄にフォーカスがあっても、
  // data-keyboard-scope 内ならこのハンドラが動く。
  useDelayedGlobalKeyDown(
    (event: KeyboardEvent) => {
      if (!isOpen) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (step === 'servers') {
          setIsOpen(false);
        } else if (step === 'server') {
          setStep('servers');
          setSelectedServerActionIndex(0);
          setActionMessage(null);
        } else if (step === 'oauth') {
          setStep('server');
          setActionMessage(null);
        } else if (step === 'tools') {
          setStep('server');
          setSelectedToolIndex(0);
        } else {
          setStep('tools');
        }
        return;
      }

      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === 'ArrowUp' ? -1 : 1;
        if (step === 'servers') {
          setSelectedServerIndex((current) =>
            Math.min(Math.max(current + delta, 0), servers.length - 1),
          );
          setSelectedServerActionIndex(0);
        } else if (step === 'server') {
          setSelectedServerActionIndex((current) =>
            Math.min(Math.max(current + delta, 0), serverActions.length - 1),
          );
        } else if (step === 'tools') {
          setSelectedToolIndex((current) =>
            Math.min(Math.max(current + delta, 0), selectedTools.length - 1),
          );
        }
        return;
      }

      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        if (step === 'servers' && servers.length > 0) {
          setStep('server');
          setSelectedServerActionIndex(0);
        } else if (step === 'server' && serverActions.length > 0) {
          const action = serverActions[selectedServerActionIndex];
          if (action) {
            void runServerAction(action);
          }
        } else if (step === 'tools' && selectedTools.length > 0) {
          setStep('tool');
        }
      }
    },
    [
      isOpen,
      selectedServerActionIndex,
      selectedTools.length,
      serverActions,
      runServerAction,
      servers.length,
      step,
    ],
  );

  if (!isOpen) return null;

  if (servers.length === 0) {
    return (
      <div className={styles.panel} data-keyboard-scope>
        <div className={styles.header}>
          <div className={styles.title}>{t('mcp.manageServers')}</div>
          <div className={styles.secondary}>
            {t('mcp.servers', { count: 0 })}
          </div>
        </div>
        <div className={styles.secondary}>{t('mcp.empty')}</div>
        <div className={styles.shortcuts}>{t('mcp.shortcut.close')}</div>
      </div>
    );
  }

  // 【補足】step ごとのタイトル・サブタイトル（三項演算子の連鎖で分岐）。
  const title =
    step === 'servers'
      ? t('mcp.manageServers')
      : step === 'server'
        ? (selectedServer?.name ?? t('mcp.manageServers'))
        : step === 'oauth'
          ? t('mcp.oauth.title')
          : step === 'tools'
            ? t('mcp.toolsForServer', {
                name: selectedServer?.name ?? t('common.server'),
              })
            : (selectedTool?.name ?? t('mcp.toolDetail'));

  const subtitle =
    step === 'servers'
      ? t('mcp.servers', { count: servers.length })
      : step === 'server'
        ? ''
        : step === 'oauth'
          ? ''
          : step === 'tools'
            ? t(
                selectedTools.length === 1 ? 'mcp.toolCount' : 'mcp.toolsCount',
                {
                  count: selectedTools.length,
                },
              )
            : (selectedTool?.serverToolName ?? selectedServer?.name ?? '');

  // 【補足】描画: 起動中サーバーがあれば注記 → ヘッダー → step に応じた本体（サーバー一覧はグループ別、
  // globalIndex は全グループ通しの番号）→ ショートカット説明。
  return (
    <div className={styles.panel} data-keyboard-scope>
      {connectingCount > 0 && (
        <div>
          <div className={styles.startup}>
            {t('mcp.starting', { count: connectingCount })}
          </div>
          <div className={styles.note}>{t('mcp.startingNote')}</div>
        </div>
      )}

      <div className={styles.header}>
        <div className={styles.title}>{title}</div>
        {subtitle && <div className={styles.secondary}>{subtitle}</div>}
      </div>

      {step === 'servers' && (
        <div className={styles.list}>
          {groupedServers.map((group) => {
            let offset = 0;
            for (const previous of groupedServers) {
              if (previous === group) break;
              offset += previous.servers.length;
            }
            return (
              <div key={group.label} className={styles.group}>
                <div className={styles.groupTitle}>{group.label}</div>
                {group.servers.map((server, index) => {
                  const globalIndex = offset + index;
                  const selected = globalIndex === selectedServerIndex;
                  const display = statusDisplay(server, t);
                  return (
                    <div
                      key={server.name}
                      className={
                        selected
                          ? `${styles.row} ${styles.selected}`
                          : styles.row
                      }
                      onClick={() => {
                        setSelectedServerIndex(globalIndex);
                        setStep('server');
                        setSelectedServerActionIndex(0);
                      }}
                      onMouseEnter={() => setSelectedServerIndex(globalIndex)}
                    >
                      <span className={styles.pointer}>
                        {selected ? '❯' : ''}
                      </span>
                      <span
                        className={styles.nameCell}
                        style={{ width: `${serverNameWidth}ch` }}
                      >
                        {server.name}
                      </span>
                      <span className={styles.separator}>·</span>
                      <span className={display.className}>
                        {display.icon} {display.text}
                      </span>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}

      {step === 'server' && selectedServer && (
        <div className={styles.detail}>
          <div className={styles.serverFields}>
            <div className={styles.serverField}>
              <span className={styles.serverFieldLabel}>
                {t('mcp.status')}:
              </span>
              <span className={statusDisplay(selectedServer, t).className}>
                {statusDisplay(selectedServer, t).icon}{' '}
                {statusDisplay(selectedServer, t).text}
              </span>
            </div>
            <div className={styles.serverField}>
              <span className={styles.serverFieldLabel}>
                {t('mcp.source')}:
              </span>
              <span>{sourceLabel(selectedServer, t)}</span>
            </div>
            <div className={styles.serverField}>
              <span className={styles.serverFieldLabel}>
                {t('mcp.command')}:
              </span>
              <span className={styles.truncate}>
                {formatServerCommand(selectedServer, t)}
              </span>
            </div>
            {selectedServer.config?.cwd && (
              <div className={styles.serverField}>
                <span className={styles.serverFieldLabel}>
                  {t('mcp.workingDirectory')}:
                </span>
                <span className={styles.truncate}>
                  {selectedServer.config.cwd}
                </span>
              </div>
            )}
            {!selectedServer.disabled && (
              <div className={styles.serverField}>
                <span className={styles.serverFieldLabel}>
                  {t('mcp.tools')}:
                </span>
                <span>
                  {t(
                    selectedTools.length === 1
                      ? 'mcp.toolCount'
                      : 'mcp.toolsCount',
                    { count: selectedTools.length },
                  )}
                </span>
              </div>
            )}
          </div>
          <div className={styles.list}>
            {serverActions.map((action, index) => {
              const selected = index === selectedServerActionIndex;
              const className = [
                styles.row,
                selected ? styles.selected : '',
                action.disabled ? styles.disabled : '',
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <div
                  key={action.id}
                  className={className}
                  onClick={() => {
                    setSelectedServerActionIndex(index);
                    void runServerAction(action);
                  }}
                >
                  <span className={styles.pointer}>{selected ? '❯' : ''}</span>
                  <span>{action.label}</span>
                </div>
              );
            })}
          </div>
          {actionMessage && (
            <pre className={styles.actionMessage}>{actionMessage}</pre>
          )}
        </div>
      )}

      {step === 'oauth' && (
        <div className={styles.oauthPage}>
          <pre className={styles.actionMessage}>
            {actionMessage ??
              (selectedServer
                ? oauthAuthMessage(selectedServer.name, t)
                : t('mcp.status.unknown'))}
          </pre>
        </div>
      )}

      {step === 'tools' && (
        <div className={styles.list}>
          {selectedTools.length === 0 ? (
            <div className={styles.secondary}>{t('mcp.emptyTools')}</div>
          ) : (
            visibleTools.map((tool, index) => {
              const actualIndex = toolScrollOffset + index;
              const selected = actualIndex === selectedToolIndex;
              const annotations = toolAnnotationText(tool, t);
              return (
                <div
                  key={tool.name}
                  className={
                    selected ? `${styles.row} ${styles.selected}` : styles.row
                  }
                  onClick={() => {
                    setSelectedToolIndex(actualIndex);
                    setStep('tool');
                  }}
                  onMouseEnter={() => setSelectedToolIndex(actualIndex)}
                >
                  <span className={styles.pointer}>{selected ? '❯' : ''}</span>
                  <span
                    className={styles.nameCell}
                    style={{ width: `${toolNameWidth}ch` }}
                  >
                    {tool.name}
                  </span>
                  {!tool.isValid ? (
                    <span className={styles.warning}>
                      {t('mcp.invalidReason', {
                        reason: tool.invalidReason || t('mcp.status.unknown'),
                      })}
                    </span>
                  ) : annotations ? (
                    <span className={styles.secondary}>{annotations}</span>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      )}

      {step === 'tools' && selectedTools.length > VISIBLE_TOOLS_COUNT && (
        <div className={styles.scrollHint}>
          {toolScrollOffset > 0 ? '↑ ' : '  '}
          {t('mcp.scrollPosition', {
            current: selectedToolIndex + 1,
            total: selectedTools.length,
          })}
          {toolScrollOffset + VISIBLE_TOOLS_COUNT < selectedTools.length
            ? ' ↓'
            : ''}
        </div>
      )}

      {step === 'tool' && selectedTool && (
        <div className={styles.detail}>
          {!selectedTool.isValid && (
            <div className={styles.invalidBlock}>
              <div className={styles.sectionTitle}>
                {t('mcp.invalidToolWarning')}
              </div>
              <div>
                {t('mcp.invalidReasonLabel')}{' '}
                {selectedTool.invalidReason || t('mcp.status.unknown')}
              </div>
              <div className={styles.secondary}>{t('mcp.invalidToolHelp')}</div>
            </div>
          )}
          {selectedTool.description && (
            <div className={styles.detailBlock}>
              <div className={styles.sectionTitle}>{t('mcp.description')}</div>
              <div className={styles.description}>
                {selectedTool.description.trim()}
              </div>
            </div>
          )}
          {toolAnnotationText(selectedTool, t) && (
            <div className={styles.detailBlock}>
              <span className={styles.sectionTitle}>
                {t('mcp.annotations')}
              </span>{' '}
              <span>{toolAnnotationText(selectedTool, t)}</span>
            </div>
          )}
          {schemaSummary(selectedTool, t)}
        </div>
      )}

      <div className={styles.shortcuts}>
        {step === 'servers'
          ? t('mcp.shortcut.selectClose')
          : step === 'server' || step === 'tools'
            ? t('mcp.shortcut.selectBack')
            : t('mcp.shortcut.back')}
      </div>
    </div>
  );
}
