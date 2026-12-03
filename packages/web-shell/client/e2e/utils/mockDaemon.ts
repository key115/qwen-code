import type { Page, Route } from '@playwright/test';
import {
  DAEMON_APPROVAL_MODES,
  type DaemonApprovalMode,
  type DaemonCapabilities,
  type DaemonChannelsSnapshot,
  type DaemonChannelPairingRequest,
  type DaemonChannelTypeCatalog,
  type DaemonPersistedBranchedSession,
  type DaemonEvent,
  type DaemonRestoredSession,
  type DaemonSession,
  type DaemonSessionArtifact,
  type DaemonSessionArtifactsEnvelope,
  type DaemonSessionGroup,
  type DaemonSessionGroupCatalog,
  type DaemonSessionCatalogVersion,
  type DaemonSessionState,
  type DaemonSessionSummary,
  type DaemonRestoredStandaloneSession,
  type DaemonStandaloneSession,
  type DaemonStandaloneSessionSummary,
  type DaemonWorkspaceExtensionsStatus,
  type DaemonWorkspaceFile,
  type DaemonGitHubPullRequestList,
  type DaemonGitRemoteInfo,
  type DaemonWorkspaceGitStatus,
  type DaemonWorkspaceMcpResourcesStatus,
  type DaemonWorkspaceMcpStatus,
  type WorkspaceExtensionProjection,
  type DaemonWorkspaceHooksStatus,
  type DaemonWorkspaceMemoryStatus,
  type DaemonWorkspaceMcpToolsStatus,
  type DaemonWorkspaceProvidersStatus,
  type DaemonWorkspaceSettingsStatus,
  type DaemonWorkspaceSkillsStatus,
  type DaemonWorkspaceToolsStatus,
  type DaemonWorkspaceVoiceStatus,
  type ExtensionActiveOperations,
  type ExtensionUpdateCheckResponse,
  type GoalControlRequest,
  type GoalSnapshotV2,
  type PermissionResponse,
  type PromptRequest,
} from '@qwen-code/sdk/daemon';
import { installBootRetry } from './bootRetry';
import { installSseTransport, type SseTransport } from './sseTransport';

// 【補足】このファイルの役割: Web Shell の Playwright E2E テスト用の「モックデーモン」。
// 本物の qwen デーモン（HTTP + SSE のサーバー）を起動せず、page.route() で
// ブラウザからデーモンへの HTTP 要求をすべて横取りし、シナリオ（WebShellDaemonScenario）
// に従って JSON を返す。SSE（`/session/:id/events`）は ./sseTransport.ts が担当する。
// 主な構成:
// 1. createWebShellDaemonScenario(): 既定値で埋めたシナリオ（状態の入れ物）を作る。
// 2. installMockDaemon(): ページにルートを登録し、受けた要求を requests に記録する。
//    戻り値の MockDaemonController でイベント送信や要求の検査ができる。
// 3. handleDaemonRoute(): パスとメソッドで分岐し、各 API の応答を組み立てる巨大な分岐。
// 呼び出し元: e2e/*.spec.ts のほぼ全て（100 ファイル以上）と、
// ./sessionListDensityFixture.ts 等のフィクスチャ。工場関数の契約は
// client/mockDaemon-fixture.test.ts（vitest）でも固定されている。
// 型は @qwen-code/sdk/daemon（packages/sdk-typescript/src/daemon）のものを使い、
// 本物のデーモン API の形とずれないようにしている。

/** One transcript page as the mock daemon serves it. （モックデーモンが返すトランスクリプト 1 ページ分） */
export interface MockTranscriptPage {
  events: DaemonEvent[];
  hasMore?: boolean;
  nextCursor?: string;
}

/** Cursors whose one-off failure has already been served, per scenario. （シナリオごとに、1 回限りの失敗応答をすでに返したカーソルの集合） */
// 【補足】WeakMap のキーはシナリオオブジェクト。シナリオが不要になれば GC で消えるため、
// テスト間で状態が残らない。transcriptPage.older の `{ status, then }` 指定で使う。
const failedTranscriptReads = new WeakMap<object, Set<string>>();

// 【補足】モックが受け取った要求 1 件の記録。テストは controller.requests を見て
// 「アプリがどの API をどんな本文で呼んだか」を検証する。
export interface DaemonRequestRecord {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

// 【補足】モックデーモンの状態全体。テストごとに createWebShellDaemonScenario() で作り、
// 必要なフィールドを上書きしてから installMockDaemon() に渡す。ルート処理は
// このオブジェクトを参照で保持し、POST などで中身を書き換える（状態を持つモック）。
export interface WebShellDaemonScenario {
  workspaceCwd: string;
  sessionId: string;
  clientId: string;
  displayName: string;
  currentModel: string;
  currentMode: string;
  capabilities: DaemonCapabilities;
  /** Extra fields merged into `GET /session/:id/supported-commands`. （`GET /session/:id/supported-commands` の応答に混ぜ込む追加フィールド） */
  supportedCommands?: Record<string, unknown>;
  /** Tasks returned by `GET /session/:id/tasks` (workflow snapshots included). （`GET /session/:id/tasks` が返すタスク。ワークフローのスナップショットも含む） */
  workflowTasks?: unknown[];
  /** Definitions served by `GET /session/:id/saved-workflows/:name`, keyed by name. （`GET /session/:id/saved-workflows/:name` が返す定義。名前がキー） */
  savedWorkflowDetails?: Record<string, Record<string, unknown>>;
  providers: DaemonWorkspaceProvidersStatus;
  skills: DaemonWorkspaceSkillsStatus;
  settings: DaemonWorkspaceSettingsStatus;
  voice: DaemonWorkspaceVoiceStatus;
  extensions: DaemonWorkspaceExtensionsStatus;
  extensionOperations: ExtensionActiveOperations;
  extensionUpdateCheck: ExtensionUpdateCheckResponse;
  mcp: DaemonWorkspaceMcpStatus;
  /**
   * Per-workspace overrides for the sidebar overview facets, keyed by the
   * workspace cwd the qualified route names. Unlisted workspaces answer the
   * scenario-level `mcp` / `skills` and empty daemon-side facets, so a spec
   * can give a secondary workspace counts that differ from the primary's.
   *
   * 日本語
   * サイドバーのワークスペース概要の各項目（facet）を、ワークスペースごとに上書きする設定。
   * キーは修飾付きルートが指すワークスペースの cwd。ここに無いワークスペースは、
   * シナリオ全体の `mcp` / `skills` と、デーモン側の空の項目で応答する。これにより
   * spec は、2 つ目のワークスペースにプライマリと異なる件数を持たせられる。
   */
  workspaceOverviews: Record<string, WorkspaceOverviewOverrides>;
  channelTypes: DaemonChannelTypeCatalog;
  channels: DaemonChannelsSnapshot;
  pairingRequests: Record<string, DaemonChannelPairingRequest[]>;
  pairingApprovals: Record<string, string[]>;
  pairingGroupApprovals: Record<string, string[]>;
  sessions: DaemonSessionSummary[];
  workspaceOrder: string[];
  workspaceOrderSaveError?: boolean;
  standaloneSessions: DaemonStandaloneSessionSummary[];
  standaloneCreateError?: {
    status: number;
    code: string;
    message: string;
  };
  sessionGroups: DaemonSessionGroup[];
  sessionCatalogVersion: DaemonSessionCatalogVersion;
  events: DaemonEvent[];
  state: DaemonSessionState;
  contextDelayMs?: number;
  providersDelayMs?: number;
  /** Artifact list returned by `GET /session/:id/artifacts`. （`GET /session/:id/artifacts` が返す成果物の一覧） */
  artifacts: DaemonSessionArtifact[];
  /**
   * Pages served by `GET /session/:id/transcript`. Unset answers an empty page,
   * which is what a session with no persisted records reads as. `older` is
   * keyed by the `cursor` the previous page handed back, so a spec can walk
   * backwards. A `{ status }` entry answers that read with a failure instead
   * of a page; with `then`, only the first read fails and later ones get the
   * page, which is how a retry is exercised.
   *
   * 日本語
   * `GET /session/:id/transcript` が返すページ。未設定なら空ページを返す（永続化された
   * 記録が無いセッションはそう見える）。`older` は直前のページが返した `cursor` をキーに
   * 持つので、spec は過去方向へ順にたどれる。`{ status }` の項目はページの代わりに失敗を返す。
   * `then` があれば最初の読み取りだけ失敗し、以降はそのページを返す。再試行の検証に使う。
   */
  transcriptPage?: MockTranscriptPage & {
    older?: Record<
      string,
      MockTranscriptPage | { status: number; then?: MockTranscriptPage }
    >;
  };
  /** File contents served by `GET /file?path=...`, keyed by requested path. （`GET /file?path=...` が返すファイル内容。要求されたパスがキー） */
  workspaceFiles: Record<string, string>;
  /**
   * Directory names `GET /workspace-path-suggestions` lists for a requested
   * prefix, keyed by that prefix with or without its trailing separator. An
   * unlisted prefix answers an empty list.
   *
   * 日本語
   * `GET /workspace-path-suggestions` が、要求された接頭辞に対して列挙するディレクトリ名。
   * キーはその接頭辞（末尾の区切り文字の有無どちらでもよい）。登録の無い接頭辞は空リストを返す。
   */
  pathSuggestions?: Record<string, string[]>;
  /**
   * Response for `GET /workspaces/:cwd/git`. Defaults to a null-branch status
   * (non-git workspace), matching the real daemon's graceful degradation.
   *
   * 日本語
   * `GET /workspaces/:cwd/git` の応答。既定はブランチが null の状態（git でないワークスペース）で、
   * 本物のデーモンが git 不在時に穏やかに機能縮退（graceful degradation）する挙動に合わせている。
   */
  gitStatus?: DaemonWorkspaceGitStatus;
  /**
   * Response for `GET /workspaces/:cwd/github/prs`. Defaults to an available,
   * empty pull-request list.
   *
   * 日本語
   * `GET /workspaces/:cwd/github/prs` の応答。既定は「利用可能・PR は 0 件」の一覧。
   */
  gitHubPrs?: DaemonGitHubPullRequestList;
  /** Response for `GET /workspaces/:cwd/git/branches`. （`GET /workspaces/:cwd/git/branches` の応答） */
  gitBranches?: unknown;
  /**
   * When true, a plain `POST .../git/checkout` (no stash/force in the body)
   * answers 409 dirty_working_tree; the stash resolution answers 200 with a
   * kept stash entry, the force resolution answers 200. Exercises the
   * branch picker's checkout resolution panel.
   *
   * 日本語
   * true のとき、素の `POST .../git/checkout`（本文に stash/force 無し）は
   * 409 dirty_working_tree（作業ツリーに未コミット変更あり）を返す。stash で解決する要求は
   * 保持された stash エントリ付きで 200、force で解決する要求は 200 を返す。
   * ブランチピッカーのチェックアウト解決パネルを検証するための設定。
   */
  gitCheckoutDirty?: boolean;
  /**
   * Remotes served by `GET /workspaces/:cwd/git/remotes`. The add/remove
   * routes mutate this array in place so later reads see earlier writes.
   *
   * 日本語
   * `GET /workspaces/:cwd/git/remotes` が返すリモート一覧。追加/削除のルートがこの配列を
   * その場で書き換えるので、後の読み取りには先の書き込みが反映される。
   */
  gitRemotes?: DaemonGitRemoteInfo[];
  /** Response for `GET /workspaces/:cwd/git/diff`. （`GET /workspaces/:cwd/git/diff` の応答） */
  gitDiff?: unknown;
  /** Response for `GET /workspaces/:cwd/git/log`. （`GET /workspaces/:cwd/git/log` の応答） */
  gitLog?: unknown;
  /** Response for `POST /session/:id/btw`. （`POST /session/:id/btw`（脇道の質問）の応答） */
  btwAnswer?: string;
  goalSnapshot: GoalSnapshotV2;
  /**
   * Per-workspace goal listings for `GET /workspaces/:id/goals`, keyed by
   * workspace id. Each entry projects exactly like the primary `/goals`
   * branch. The route gates on `capabilities.workspaces` registration (400
   * `workspace_mismatch`) and trust (403 `untrusted_workspace`), not on map
   * membership: an advertised workspace absent from the map lists empty.
   * An entry keyed by the PRIMARY workspace id is ignored — the primary
   * always derives from `goalSnapshot` on both surfaces.
   *
   * 日本語
   * `GET /workspaces/:id/goals` 用の、ワークスペースごとのゴール一覧。キーはワークスペース ID。
   * 各項目はプライマリの `/goals` 分岐とまったく同じ形に変換される。このルートの可否は
   * マップに含まれるかではなく、`capabilities.workspaces` への登録（未登録なら 400
   * `workspace_mismatch`）と信頼状態（未信頼なら 403 `untrusted_workspace`）で決まる。
   * 広告済みでマップに無いワークスペースは空の一覧になる。
   * プライマリのワークスペース ID をキーにした項目は無視される。プライマリは両方の経路で
   * 常に `goalSnapshot` から導出されるため。
   */
  goalsByWorkspace?: Record<
    string,
    {
      sessionId: string;
      displayName?: string | null;
      snapshot: GoalSnapshotV2;
    }
  >;
  /**
   * Sessions allocated by `POST /session` with a non-primary cwd. The real
   * daemon creates a fresh session in the requested workspace; the mock
   * mirrors that so picker-targeted creation and stranded-retry flows can
   * prove WHERE a goal landed (a fixed primary session id would reduce every
   * goal into the primary snapshot). Each entry owns its goal snapshot.
   *
   * 日本語
   * プライマリ以外の cwd を指定した `POST /session` で割り当てられたセッション。本物の
   * デーモンは要求されたワークスペースに新しいセッションを作るので、モックもそれに倣う。
   * これにより、ピッカーでワークスペースを指定した作成や、取り残された再試行（stranded-retry）の
   * フローで、ゴールが「どこに」作られたかを証明できる（固定のプライマリセッション ID を返すと、
   * すべてのゴールがプライマリのスナップショットに集約されてしまう）。各項目は自分のゴール
   * スナップショットを持つ。
   */
  allocatedSessions: Array<{
    sessionId: string;
    workspaceCwd: string;
    displayName: string | null;
    snapshot: GoalSnapshotV2;
  }>;
  midTurnMessages: Array<{ messageId: string; text: string }>;
  /** Stateful response and replay used by historical branch E2E flows. （過去の地点から分岐（branch）する E2E フローで使う、状態を持つ応答とリプレイ用イベント） */
  branch?: {
    sessionId: string;
    clientId?: string;
    displayName: string;
    events: DaemonEvent[];
  };
}

// 【補足】installMockDaemon() の戻り値。テストはこれを通じて SSE イベントを流し
// （sendEvent/burstEvents）、記録された要求を種類別に取り出して検証する。
// promptRequests() などは requests をメソッドとパスで絞り込むだけのヘルパー。
export interface MockDaemonController {
  scenario: WebShellDaemonScenario;
  sse: SseTransport<DaemonEvent>;
  requests: readonly DaemonRequestRecord[];
  sendEvent(event: DaemonEvent): Promise<void>;
  burstEvents(events: readonly DaemonEvent[]): Promise<void>;
  promptRequests(): DaemonRequestRecord[];
  permissionRequests(): DaemonRequestRecord[];
  modelRequests(): DaemonRequestRecord[];
  branchRequests(): DaemonRequestRecord[];
  configOptionRequests(): DaemonRequestRecord[];
}

export interface WorkspaceOverviewOverrides {
  mcp?: Partial<DaemonWorkspaceMcpStatus>;
  skills?: Partial<DaemonWorkspaceSkillsStatus>;
  extensions?: Partial<WorkspaceExtensionProjection>;
  memory?: Partial<DaemonWorkspaceMemoryStatus>;
  hooks?: Partial<DaemonWorkspaceHooksStatus>;
}

// 【補足】createWebShellDaemonScenario() の引数の型。Omit で入れ子オブジェクト系の
// フィールドを除いてから Partial（全フィールド省略可）にし、除いたものは改めて
// Partial<...> 付きで足し直している。つまり capabilities 等は「一部のキーだけ」上書きできる。
type ScenarioOverrides = Partial<
  Omit<
    WebShellDaemonScenario,
    | 'capabilities'
    | 'providers'
    | 'skills'
    | 'settings'
    | 'voice'
    | 'extensions'
    | 'extensionOperations'
    | 'extensionUpdateCheck'
    | 'mcp'
    | 'workspaceOverviews'
    | 'channelTypes'
    | 'channels'
    | 'pairingRequests'
    | 'pairingApprovals'
    | 'pairingGroupApprovals'
    | 'sessions'
    | 'sessionGroups'
    | 'sessionCatalogVersion'
    | 'state'
  >
> & {
  capabilities?: Partial<DaemonCapabilities>;
  providers?: Partial<DaemonWorkspaceProvidersStatus>;
  skills?: Partial<DaemonWorkspaceSkillsStatus>;
  settings?: Partial<DaemonWorkspaceSettingsStatus>;
  voice?: Partial<DaemonWorkspaceVoiceStatus>;
  extensions?: Partial<DaemonWorkspaceExtensionsStatus>;
  extensionOperations?: Partial<ExtensionActiveOperations>;
  extensionUpdateCheck?: Partial<ExtensionUpdateCheckResponse>;
  mcp?: Partial<DaemonWorkspaceMcpStatus>;
  workspaceOverviews?: Record<string, WorkspaceOverviewOverrides>;
  channelTypes?: DaemonChannelTypeCatalog;
  channels?: DaemonChannelsSnapshot;
  pairingRequests?: Record<string, DaemonChannelPairingRequest[]>;
  pairingApprovals?: Record<string, string[]>;
  pairingGroupApprovals?: Record<string, string[]>;
  sessions?: DaemonSessionSummary[];
  sessionGroups?: DaemonSessionGroup[];
  sessionCatalogVersion?: DaemonSessionCatalogVersion;
  state?: Partial<DaemonSessionState>;
};

// 【補足】固定のタイムスタンプ。現在時刻を使うとスクリーンショット比較や相対時刻表示が
// 実行のたびに変わるため、決め打ちにしている。
const now = '2026-07-03T00:00:00.000Z';

// 【補足】シナリオ内で「現在のモデル」を表す複数の場所（currentModel、state.models、
// providers の current と各モデルの isCurrent）を一括で更新する。
// モデル切り替え要求を受けたルート（このファイルの handleDaemonRoute 内）から呼ばれる。
export function applyScenarioCurrentModel(
  scenario: WebShellDaemonScenario,
  modelId: string,
): void {
  scenario.currentModel = modelId;
  const models =
    scenario.state.models && typeof scenario.state.models === 'object'
      ? scenario.state.models
      : {};
  scenario.state.models = {
    ...models,
    currentModelId: modelId,
  };
  scenario.providers = {
    ...scenario.providers,
    current: {
      ...scenario.providers.current,
      modelId,
      fastModelId: modelId,
    },
    providers: scenario.providers.providers.map((provider) => ({
      ...provider,
      models: provider.models?.map((model) => ({
        ...model,
        isCurrent: model.modelId === modelId,
      })),
    })),
  };
}

// 【補足】既定値で埋めたシナリオを作る工場関数。overrides で渡したフィールドだけが
// 既定値を上書きする（`??` は左辺が null/undefined のときだけ右辺を使う演算子）。
// オブジェクトのスプレッド `...(overrides.xxx ?? {})` は、既定オブジェクトに上書き分を
// 浅くマージする書き方（Java なら一つずつ setter を呼ぶ処理に相当）。
export function createWebShellDaemonScenario(
  overrides: ScenarioOverrides = {},
): WebShellDaemonScenario {
  const workspaceCwd = overrides.workspaceCwd ?? '/tmp/qwen-web-shell-e2e';
  const sessionId = overrides.sessionId ?? 'web-shell-e2e-session';
  const clientId = overrides.clientId ?? 'web-shell-e2e-client';
  const displayName = overrides.displayName ?? 'E2E Harness Session';
  const currentModel = overrides.currentModel ?? 'qwen-test';
  const currentMode = overrides.currentMode ?? 'default';
  const state: DaemonSessionState = {
    displayName,
    models: {
      currentModelId: currentModel,
      availableModels: [
        {
          modelId: currentModel,
          baseModelId: currentModel,
          name: 'Qwen Test',
          contextLimit: 32_768,
        },
        {
          modelId: 'qwen-test-alt',
          baseModelId: 'qwen-test-alt',
          name: 'Qwen Test Alt',
          contextLimit: 16_384,
        },
      ],
    },
    modes: {
      currentModeId: currentMode,
    },
    ...(overrides.state ?? {}),
  };

  // 【補足】デーモンが GET /capabilities で返す内容。features に並んだ機能だけを
  // Web Shell は有効化するので、テストは必要な feature を追加して UI を出し分ける。
  const capabilities: DaemonCapabilities = {
    v: 1,
    mode: 'http-bridge',
    features: [
      'session_events',
      'permission_vote',
      'session_permission_vote',
      'session_scope_override',
      'session_source_metadata',
      'session_btw_stream',
      'workspace_settings',
      'workspace_voice',
    ],
    modelServices: ['qwen-test'],
    transports: ['rest-sse'],
    workspaceCwd,
    qwenCodeVersion: '0.0.0-e2e',
    ...(overrides.capabilities ?? {}),
  };

  const providers: DaemonWorkspaceProvidersStatus = {
    v: 1,
    workspaceCwd,
    initialized: true,
    acpChannelLive: true,
    approvalMode: currentMode as DaemonWorkspaceProvidersStatus['approvalMode'],
    current: {
      authType: 'qwen-oauth',
      modelId: currentModel,
      fastModelId: currentModel,
    },
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'qwen-oauth',
        current: true,
        models: [
          {
            modelId: currentModel,
            baseModelId: currentModel,
            name: 'Qwen Test',
            contextLimit: 32_768,
            isCurrent: true,
            isRuntime: true,
          },
          {
            modelId: 'qwen-test-alt',
            baseModelId: 'qwen-test-alt',
            name: 'Qwen Test Alt',
            contextLimit: 16_384,
            isCurrent: false,
            isRuntime: true,
          },
        ],
      },
    ],
    ...(overrides.providers ?? {}),
  };

  const skills: DaemonWorkspaceSkillsStatus = {
    v: 1,
    workspaceCwd,
    initialized: true,
    skills: [],
    ...(overrides.skills ?? {}),
  };

  const settings: DaemonWorkspaceSettingsStatus = {
    v: 1,
    settings: [],
    ...(overrides.settings ?? {}),
  };

  const voice: DaemonWorkspaceVoiceStatus = {
    v: 1,
    workspaceCwd,
    enabled: false,
    mode: 'hold',
    language: 'en',
    voiceModel: null,
    availableVoiceModels: [],
    ...(overrides.voice ?? {}),
  };

  const extensions: DaemonWorkspaceExtensionsStatus = {
    v: 1,
    workspaceCwd,
    initialized: true,
    extensions: [],
    errors: [],
    ...(overrides.extensions ?? {}),
  };

  const extensionOperations: ExtensionActiveOperations = {
    v: 1,
    operations: [],
    ...(overrides.extensionOperations ?? {}),
  };

  const extensionUpdateCheck: ExtensionUpdateCheckResponse = {
    states: {},
    ...(overrides.extensionUpdateCheck ?? {}),
  };

  const mcp: DaemonWorkspaceMcpStatus = {
    v: 1,
    workspaceCwd,
    initialized: true,
    discoveryState: 'completed',
    servers: [],
    errors: [],
    clientCount: 0,
    budgetMode: 'off',
    budgets: [],
    ...(overrides.mcp ?? {}),
  };

  // Clone the caller-supplied collections that routes mutate in place:
  // sessions here, standaloneSessions, midTurnMessages and gitRemotes below,
  // and goalsByWorkspace. gitRemotes counts because materializeRemotes hands
  // the array itself to the add/remove routes, which splice and push it.
  // Notification-path cases mutate these after install, and without the clone
  // that mutation would reach the caller's fixture and leak into every later
  // case sharing it. installMockDaemon still holds the scenario itself by
  // reference, so those mutations stay visible to routes. allocatedSessions is
  // factory-owned, and whole-field reassignments (capabilities, channels,
  // providers, pairing*, workspaceOrder, goalSnapshot) replace the reference
  // rather than writing into the caller's value, so neither needs a clone.
  //
  // 日本語
  // ルートがその場で書き換える、呼び出し元から渡されたコレクションを複製（clone）する。
  // 対象はここの sessions、下の standaloneSessions・midTurnMessages・gitRemotes、
  // そして goalsByWorkspace。gitRemotes が含まれるのは、materializeRemotes が配列そのものを
  // 追加/削除ルートに渡し、そこで splice や push されるため。
  // 通知経路のテストケースはインストール後にこれらを書き換える。複製しないと、その変更が
  // 呼び出し元のフィクスチャに届き、同じフィクスチャを共有する後続のケースすべてに漏れる。
  // installMockDaemon は引き続きシナリオ自体を参照で保持するので、その変更はルートから見える。
  // allocatedSessions は工場関数が所有するものであり、またフィールドを丸ごと再代入するもの
  // （capabilities, channels, providers, pairing*, workspaceOrder, goalSnapshot）は
  // 呼び出し元の値に書き込まず参照を置き換えるだけなので、どちらも複製は不要。
  // 【補足】structuredClone はブラウザ/Node 標準のディープコピー関数。
  const sessions = structuredClone(
    overrides.sessions ?? [
      {
        sessionId,
        workspaceCwd,
        createdAt: now,
        updatedAt: now,
        displayName,
        clientCount: 1,
        hasActivePrompt: false,
      },
      {
        sessionId: 'previous-session',
        workspaceCwd,
        createdAt: now,
        updatedAt: now,
        displayName: 'Previous Session',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  );

  return {
    workspaceCwd,
    sessionId,
    clientId,
    displayName,
    currentModel,
    currentMode,
    capabilities,
    providers,
    skills,
    settings,
    voice,
    extensions,
    extensionOperations,
    extensionUpdateCheck,
    mcp,
    workspaceOverviews: overrides.workspaceOverviews ?? {},
    channelTypes: overrides.channelTypes ?? [],
    channels: overrides.channels ?? { revision: '1', instances: {} },
    pairingRequests: overrides.pairingRequests ?? {},
    pairingApprovals: overrides.pairingApprovals ?? {},
    pairingGroupApprovals: overrides.pairingGroupApprovals ?? {},
    sessions,
    workspaceOrder: overrides.workspaceOrder ?? [],
    workspaceOrderSaveError: overrides.workspaceOrderSaveError,
    standaloneSessions: structuredClone(overrides.standaloneSessions ?? []),
    standaloneCreateError: overrides.standaloneCreateError,
    sessionGroups: overrides.sessionGroups ?? [],
    sessionCatalogVersion: overrides.sessionCatalogVersion ?? {
      generation: 'web-shell-e2e',
      revision: 0,
    },
    events: overrides.events ?? [],
    state,
    contextDelayMs: overrides.contextDelayMs,
    supportedCommands: overrides.supportedCommands,
    workflowTasks: overrides.workflowTasks,
    savedWorkflowDetails: overrides.savedWorkflowDetails,
    providersDelayMs: overrides.providersDelayMs,
    artifacts: overrides.artifacts ?? [],
    transcriptPage: overrides.transcriptPage,
    workspaceFiles: overrides.workspaceFiles ?? {},
    pathSuggestions: overrides.pathSuggestions,
    gitStatus: overrides.gitStatus,
    gitHubPrs: overrides.gitHubPrs,
    gitBranches: overrides.gitBranches,
    gitCheckoutDirty: overrides.gitCheckoutDirty,
    gitRemotes: overrides.gitRemotes
      ? structuredClone(overrides.gitRemotes)
      : undefined,
    gitDiff: overrides.gitDiff,
    gitLog: overrides.gitLog,
    btwAnswer: overrides.btwAnswer,
    goalSnapshot: overrides.goalSnapshot ?? {
      v: 2,
      goal: null,
      activity: 'idle',
    },
    goalsByWorkspace: overrides.goalsByWorkspace
      ? structuredClone(overrides.goalsByWorkspace)
      : undefined,
    allocatedSessions: [],
    midTurnMessages: structuredClone(overrides.midTurnMessages ?? []),
    branch: overrides.branch,
  };
}

/**
 * One daemon installed on a page, addressable by the proxy routes the shell
 * uses to reach a second computer without navigating away from the first.
 *
 * 日本語
 * ページにインストールされたデーモン 1 つ。Web Shell が 1 台目のコンピューターから
 * 画面遷移せずに 2 台目へアクセスする際に使うプロキシルートから、宛先として参照できる。
 */
interface DaemonPeer {
  scenario: WebShellDaemonScenario;
  requests: DaemonRequestRecord[];
}

/**
 * Daemons installed on one page, keyed by origin. A real daemon answers
 * `/remote-workspace-path-suggestions` and `/remote-workspaces` by fetching the
 * target daemon server-side; the mock has no server side, so the route handler
 * for the page origin dispatches to the mock installed for the target origin
 * and records the forwarded request there, exactly as the upstream daemon would
 * see it. Keyed by page so scenarios never leak between tests.
 *
 * 日本語
 * 1 つのページにインストールされたデーモン群。キーはオリジン。本物のデーモンは
 * `/remote-workspace-path-suggestions` と `/remote-workspaces` に対し、サーバー側で
 * 宛先デーモンへ fetch して応答する。モックにはサーバー側が無いので、ページのオリジン用の
 * ルートハンドラーが宛先オリジン用にインストールされたモックへ処理を振り分け、転送された
 * 要求をそちら側に記録する（上流のデーモンが見るのとまったく同じ形で）。
 * キーをページにしているので、シナリオがテスト間で漏れることはない。
 */
const installedDaemons = new WeakMap<Page, Map<string, DaemonPeer>>();

// 【補足】モックデーモンをページに取り付ける中心関数。手順:
// 1. baseURL のオリジンをキーに、このシナリオと要求記録を installedDaemons に登録する。
// 2. ブート再試行（./bootRetry.ts）と SSE 疑似トランスポート（./sseTransport.ts）を仕込む。
// 3. page.route() で `${baseOrigin}/**` を横取りし、デーモンの API パスなら記録してから
//    handleDaemonRoute() で応答する。それ以外（Vite の静的ファイル等）は fallback で素通し。
// 4. テストから操作するための MockDaemonController を返す。
// page.goto() より前に呼ぶ必要がある（ルートと init script はナビゲーション前に登録するもの）。
export async function installMockDaemon(
  page: Page,
  scenario: WebShellDaemonScenario,
  options: { baseURL?: string } = {},
): Promise<MockDaemonController> {
  const baseURL = options.baseURL ?? getPlaywrightBaseURL();
  const baseOrigin = new URL(baseURL).origin;
  const requests: DaemonRequestRecord[] = [];
  const peers = installedDaemons.get(page) ?? new Map<string, DaemonPeer>();
  installedDaemons.set(page, peers);
  peers.set(baseOrigin, { scenario, requests });
  const resolvePeer = (origin: string): DaemonPeer | undefined =>
    origin ? peers.get(origin) : undefined;
  // Most app specs install their daemon before navigating, so hooking the
  // boot retry here covers them without a page-setup line in each spec.
  //
  // 日本語
  // ほとんどのアプリの spec はナビゲーション前にデーモンをインストールするので、ここで
  // ブート再試行を仕込めば、各 spec にページ準備の行を足さずに全部をカバーできる。
  await installBootRetry(page);
  const sse = await installSseTransport<DaemonEvent>(page, { baseURL });

  await page.route(`${baseOrigin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname;

    // 【補足】route.fallback() は「このハンドラーでは処理せず、次に登録されたハンドラー
    // （無ければ実ネットワーク / Vite 開発サーバー）に渡す」という Playwright の操作。
    if (url.origin !== baseOrigin) {
      await route.fallback();
      return;
    }

    if (!isDaemonPath(path)) {
      await route.fallback();
      return;
    }

    const body = readRequestBody(request.postData());
    requests.push({
      method,
      path,
      body,
      headers: request.headers(),
    });

    // 【補足】isDaemonPath は「デーモンのパスか」、isDaemonRoute は「そのパスで
    // このメソッドを受け付けるか」を判定する 2 段構え。パスは知っているがメソッドが
    // 対応外なら 405 を返し、テストで想定外の呼び出しが目立つようにする。
    if (!isDaemonRoute(method, path)) {
      await methodNotAllowed(route, method, path);
      return;
    }

    await handleDaemonRoute(
      route,
      method,
      path,
      scenario,
      body,
      url.searchParams,
      resolvePeer,
    );
  });

  return {
    scenario,
    sse,
    requests,
    sendEvent: (event) => sse.send(event),
    burstEvents: (events) => sse.burst(events),
    promptRequests: () =>
      requests.filter((request) =>
        /\/session\/[^/]+\/prompt\/?$/.test(request.path),
      ),
    permissionRequests: () =>
      requests.filter((request) => /\/permission\/[^/]+$/.test(request.path)),
    modelRequests: () =>
      requests.filter((request) =>
        /\/session\/[^/]+\/model$/.test(request.path),
      ),
    branchRequests: () =>
      requests.filter((request) =>
        /\/session\/[^/]+\/branch\/?$/.test(request.path),
      ),
    configOptionRequests: () =>
      requests.filter((request) =>
        /\/session\/[^/]+\/config-option$/.test(request.path),
      ),
  };
}

// 【補足】以下の *Event() 関数は、SSE で流す DaemonEvent を組み立てるテスト用ヘルパー。
// spec からは controller.sendEvent(userTextEvent('...')) のように使う。
// id を指定すると SSE イベント ID になり、再接続時の Last-Event-ID 再開などを試せる【推測】。
// session_update 系は ACP（Agent Client Protocol）の sessionUpdate 通知の形をなぞっている。
export function userTextEvent(
  text: string,
  options: { id?: number; sessionId?: string; promptId?: string } = {},
): DaemonEvent {
  return sessionUpdateEvent(
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text },
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      // Mirrors the production replay stamp: the user record's
      // daemonPromptId lands in the chunk's `_meta.promptId`.
      // （本番のリプレイ時の刻印をなぞっている。ユーザー記録の daemonPromptId が
      // チャンクの `_meta.promptId` に入る。）
      ...(options.promptId ? { _meta: { promptId: options.promptId } } : {}),
    },
    options.id,
  );
}

export function assistantTextEvent(
  text: string,
  options: {
    id?: number;
    sessionId?: string;
    branchRecordId?: string;
  } = {},
): DaemonEvent {
  return sessionUpdateEvent(
    {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.branchRecordId
        ? {
            _meta: {
              qwenTranscript: { branchRecordId: options.branchRecordId },
            },
          }
        : {}),
    },
    options.id,
  );
}

export function thoughtTextEvent(
  text: string,
  options: { id?: number; sessionId?: string } = {},
): DaemonEvent {
  return sessionUpdateEvent(
    {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text },
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    },
    options.id,
  );
}

export function toolCallEvent(
  toolCallId: string,
  toolName: string,
  rawInput: Record<string, unknown>,
  options: { id?: number; rawOutput?: Record<string, unknown> } = {},
): DaemonEvent {
  return sessionUpdateEvent(
    {
      sessionUpdate: 'tool_call',
      toolCallId,
      toolName,
      title: toolName,
      kind: 'other',
      status: 'completed',
      rawInput,
      ...(options.rawOutput ? { rawOutput: options.rawOutput } : {}),
    },
    options.id,
  );
}

// 【補足】1 ターン（プロンプトへの応答）の完了を知らせるイベント。UI はこれを受けて
// 「生成中」状態を解除する。
export function turnCompleteEvent(
  promptId: string,
  options: { id?: number; sessionId?: string } = {},
): DaemonEvent {
  return {
    ...(options.id !== undefined ? { id: options.id } : {}),
    v: 1,
    type: 'turn_complete',
    data: {
      promptId,
      sessionId: options.sessionId,
      stopReason: 'end_turn',
    },
  };
}

// 【補足】接続直後に過去イベントを再送（replay）し終えたことを知らせるイベント。
export function replayCompleteEvent(
  options: { replayedCount?: number; sessionId?: string } = {},
): DaemonEvent {
  return {
    v: 1,
    type: 'replay_complete',
    data: {
      sessionId: options.sessionId,
      replayedCount: options.replayedCount ?? 0,
    },
  };
}

// 【補足】ツール実行の許可を求めるイベント。既定では Bash コマンドに対する
// 「許可 / 拒否」の 2 択を出す。UI の承認ダイアログのテストで使う。
export function permissionRequestEvent(
  requestId: string,
  options: { id?: number; sessionId?: string; toolCall?: unknown } = {},
): DaemonEvent {
  return {
    ...(options.id !== undefined ? { id: options.id } : {}),
    v: 1,
    type: 'permission_request',
    data: {
      requestId,
      sessionId: options.sessionId,
      toolCall: options.toolCall ?? {
        name: 'Bash',
        input: {
          command: 'printf web-shell-e2e',
        },
      },
      options: [
        { optionId: 'allow_once', label: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', label: 'Reject', kind: 'reject_once' },
      ],
    },
  };
}

function sessionUpdateEvent(
  update: Record<string, unknown>,
  id?: number,
): DaemonEvent {
  return {
    ...(id !== undefined ? { id } : {}),
    v: 1,
    type: 'session_update',
    data: { update },
  };
}

// 【補足】環境変数 PLAYWRIGHT_BASE_URL / PLAYWRIGHT_PORT から、テスト対象の
// Vite サーバーの URL を決める（playwright.config.ts と同じ既定ポート 5174）。
function getPlaywrightBaseURL(): string {
  const port = process.env['PLAYWRIGHT_PORT'] ?? '5174';
  return process.env['PLAYWRIGHT_BASE_URL'] ?? `http://127.0.0.1:${port}`;
}

// 【補足】要求本文を JSON として読む。JSON でなければ生の文字列のまま返す。
function readRequestBody(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// Mirror production query modes: `group=pinned` is the pinned bucket;
// `group=all` (and missing group) returns the full active list. The UI
// renders pinned rows in the Pinned section and keeps them inside their
// named groups; unassigned pinned rows stay out of Ungrouped.
//
// 日本語
// 本番のクエリモードをなぞる。`group=pinned` はピン留めの区分、`group=all`
// （および group 指定なし）は有効なセッションの全件を返す。UI はピン留めの行を
// Pinned セクションに表示しつつ、名前付きグループの中にも残す。グループ未割り当ての
// ピン留め行は Ungrouped には出さない。
// 【補足】sourceType=default のときは、sourceType 未設定と 'qwen-live' も既定扱いで含める。
function filterScenarioSessions(
  scenario: WebShellDaemonScenario,
  searchParams: URLSearchParams,
  workspaceCwd: string,
): DaemonSessionSummary[] {
  const group = searchParams.get('group');
  const sourceType = searchParams.get('sourceType');
  const workspaceSessions = scenario.sessions.filter(
    (session) => session.workspaceCwd === workspaceCwd,
  );
  const sourceSessions = sourceType
    ? workspaceSessions.filter(
        (session) =>
          session.sourceType === sourceType ||
          (sourceType === 'default' &&
            (session.sourceType === undefined ||
              session.sourceType === 'qwen-live')),
      )
    : workspaceSessions;
  return group === 'pinned'
    ? sourceSessions.filter((session) => Boolean(session.isPinned))
    : sourceSessions;
}

type WorkspaceSessionsRouteMatch = {
  workspaceCwd: string;
  liveState: boolean;
};

function decodeRouteSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

// 【補足】`/workspaces/:cwd/sessions`（および旧形式 `/workspace/:cwd/sessions`）と
// `/workspaces/:cwd/sessions/live-state` を判定し、デコード済みの cwd を返す。
// cwd の URL デコードに失敗した場合は undefined（＝一致しない）として扱う。
function matchWorkspaceSessionsRoute(
  path: string,
): WorkspaceSessionsRouteMatch | undefined {
  const liveStateMatch = path.match(
    /^\/workspaces\/([^/]+)\/sessions\/live-state\/?$/,
  );
  if (liveStateMatch) {
    const workspaceCwd = decodeRouteSegment(liveStateMatch[1]);
    if (workspaceCwd === undefined) return undefined;
    return {
      workspaceCwd,
      liveState: true,
    };
  }

  const sessionsMatch =
    path.match(/^\/workspaces\/([^/]+)\/sessions\/?$/) ??
    path.match(/^\/workspace\/([^/]+)\/sessions\/?$/);
  if (!sessionsMatch) {
    return undefined;
  }
  const workspaceCwd = decodeRouteSegment(sessionsMatch[1]);
  if (workspaceCwd === undefined) return undefined;

  return {
    workspaceCwd,
    liveState: false,
  };
}

// 【補足】モックが「デーモンの API」として扱うパスの一覧。ここで true にならないパスは
// 横取りせず Vite 側へ流す。新しい API をモックするときは、ここと isDaemonRoute()、
// handleDaemonRoute() の 3 か所に追加する必要がある。
// `/workspace/...`（単数形）は旧来のプライマリワークスペース用、`/workspaces/:cwd/...`
// （複数形）はワークスペースを明示する新しい形式のルート。
function isDaemonPath(path: string): boolean {
  return (
    path === '/health' ||
    path === '/daemon/status' ||
    path === '/capabilities' ||
    path === '/workspace-order' ||
    path === '/brand' ||
    path === '/auth/subscription' ||
    path === '/workspace/models' ||
    path === '/workspace/settings' ||
    path === '/workspace/hooks' ||
    path === '/workspace/providers' ||
    path === '/workspace/skills' ||
    path === '/workspace/tools' ||
    path === '/workspace/extensions' ||
    path === '/workspace/extensions/operations' ||
    path === '/workspace/extensions/check-updates' ||
    path === '/workspace/mcp' ||
    path === '/workspace/voice' ||
    path === '/workspace-path-suggestions' ||
    path === '/remote-workspace-path-suggestions' ||
    path === '/remote-workspaces' ||
    path === '/workspaces' ||
    /^\/workspaces\/[^/]+\/(voice|providers|settings)\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/skills\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/(mcp|extensions|memory|hooks)\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/open\/?$/.test(path) ||
    /^\/workspace\/mcp\/[^/]+\/tools\/?$/.test(path) ||
    /^\/workspace\/mcp\/[^/]+\/resources\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/channel-types\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/channels\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/channels\/[^/]+\/pairing-requests(?:\/approve)?\/?$/.test(
      path,
    ) ||
    /^\/workspaces\/[^/]+\/channels\/[^/]+\/pairing-approvals\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/channels\/[^/]+\/?$/.test(path) ||
    Boolean(matchWorkspaceSessionsRoute(path)) ||
    /^\/workspace\/.+\/sessions\/search\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/sessions\/search\/?$/.test(path) ||
    /^\/workspace\/.+\/session-groups\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/session-groups\/?$/.test(path) ||
    /^\/workspaces\/.+\/git\/?$/.test(path) ||
    /^\/workspaces\/.+\/git\/(branches|checkout|branch|push|pull|commit|diff|log|remotes|remote(?:\/remove)?)\/?$/.test(
      path,
    ) ||
    // Remotes are scoped-only in the real daemon; the legacy git table
    // intentionally omits them.
    // （本物のデーモンではリモート操作はワークスペース指定のルートにしか無い。
    // 旧来の git ルート一覧では意図的に省いている。）
    /^\/workspace\/git\/(branches|checkout|branch|push|pull|commit|diff|log)\/?$/.test(
      path,
    ) ||
    /^\/workspaces\/.+\/github\/prs\/?$/.test(path) ||
    /^\/workspaces\/.+\/github\/(prs\/create|default-branch)\/?$/.test(path) ||
    /^\/workspace\/github\/(prs\/create|default-branch)\/?$/.test(path) ||
    path === '/session' ||
    path === '/standalone/sessions' ||
    /^\/standalone\/sessions\/[^/]+(?:\/(?:load|resume|repair-directory|metadata|export))?\/?$/.test(
      path,
    ) ||
    path === '/goals' ||
    /^\/workspaces\/[^/]+\/goals\/?$/.test(path) ||
    /^\/file\/?$/.test(path) ||
    /^\/session\/[^/]+\/metadata\/?$/.test(path) ||
    /^\/workspaces\/[^/]+\/session\/[^/]+\/metadata\/?$/.test(path) ||
    /^\/session\/[^/]+\/artifacts\/?$/.test(path) ||
    /^\/session\/[^/]+\/transcript\/?$/.test(path) ||
    /^\/permission\/[^/]+\/?$/.test(path) ||
    /^\/session\/[^/]+\/pending-prompts(?:\/[^/]+)?\/?$/.test(path) ||
    /^\/session\/[^/]+\/goal\/?$/.test(path) ||
    /^\/session\/[^/]+\/status\/?$/.test(path) ||
    /^\/session\/[^/]+\/stats\/?$/.test(path) ||
    /^\/session\/[^/]+\/tasks\/?$/.test(path) ||
    /^\/session\/[^/]+\/saved-workflows\/[^/]+\/?$/.test(path) ||
    /^\/session\/[^/]+\/mid-turn-message\/?$/.test(path) ||
    /^\/session\/[^/]+\/mid-turn-messages(?:\/[^/]+)?\/?$/.test(path) ||
    /^\/session\/[^/]+\/btw\/stream(?:\/[^/]+)?\/?$/.test(path) ||
    /^\/session\/[^/]+\/(load|resume|branch|prompt|permission\/[^/]+|context|supported-commands|events|model|config-option|approval-mode|heartbeat|cancel|detach|btw)\/?$/.test(
      path,
    )
  );
}

// 【補足】パスとメソッドの組み合わせが、モックの対応範囲かを返す。false なら
// installMockDaemon() 内で 405（methodNotAllowed）になる。
function isDaemonRoute(method: string, path: string): boolean {
  if ((method === 'GET' || method === 'POST') && path === '/workspace-order')
    return true;
  if (
    method === 'GET' &&
    (path === '/health' ||
      path === '/daemon/status' ||
      path === '/capabilities' ||
      path === '/brand')
  ) {
    return true;
  }
  if (method === 'GET' && path === '/auth/subscription') return true;
  if (method === 'GET' && path === '/workspace/models') return true;
  if (method === 'DELETE' && path === '/workspace/models') return true;
  if (method === 'GET' && path === '/workspace-path-suggestions') return true;
  if (method === 'GET' && path === '/remote-workspace-path-suggestions') {
    return true;
  }
  if (method === 'POST' && path === '/workspaces') return true;
  if (method === 'POST' && path === '/remote-workspaces') return true;
  if (
    (method === 'GET' || method === 'POST') &&
    path === '/workspace/settings'
  ) {
    return true;
  }
  if (
    (method === 'GET' || method === 'DELETE') &&
    /^\/workspaces\/[^/]+\/channels\/[^/]+\/pairing-approvals\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'GET' && path === '/workspace/providers') return true;
  if (method === 'GET' && path === '/workspace/hooks') return true;
  if (method === 'GET' && path === '/workspace/skills') return true;
  if (method === 'GET' && path === '/workspace/tools') return true;
  if (method === 'GET' && path === '/workspace/extensions') return true;
  if (method === 'GET' && path === '/workspace/extensions/operations') {
    return true;
  }
  if (method === 'POST' && path === '/workspace/extensions/check-updates') {
    return true;
  }
  if (method === 'GET' && path === '/workspace/mcp') return true;
  if (method === 'GET' && path === '/workspace/voice') return true;
  if (
    (method === 'GET' || method === 'POST') &&
    /^\/workspaces\/[^/]+\/settings\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/(voice|providers)\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/skills\/?$/.test(path)) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/(mcp|extensions|memory|hooks)\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'POST' && /^\/workspaces\/[^/]+\/open\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/workspace\/mcp\/[^/]+\/tools\/?$/.test(path)) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/workspace\/mcp\/[^/]+\/resources\/?$/.test(path)
  ) {
    return true;
  }
  const workspaceSessionsRoute = matchWorkspaceSessionsRoute(path);
  if (method === 'GET' && workspaceSessionsRoute) {
    return true;
  }
  if (
    method === 'GET' &&
    (/^\/workspace\/.+\/sessions\/search\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/sessions\/search\/?$/.test(path))
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    (/^\/workspace\/.+\/session-groups\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/session-groups\/?$/.test(path))
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    (/^\/workspaces\/[^/]+\/channel-types\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/channels\/?$/.test(path))
  ) {
    return true;
  }
  if (
    (method === 'PUT' || method === 'DELETE') &&
    /^\/workspaces\/[^/]+\/channels\/[^/]+\/?$/.test(path)
  ) {
    return true;
  }
  if (
    (method === 'GET' || method === 'POST') &&
    /^\/workspaces\/[^/]+\/channels\/[^/]+\/pairing-requests(?:\/approve)?\/?$/.test(
      path,
    )
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/.+\/git\/(branches|diff|log|remotes)\/?$/.test(path)
  )
    return true;
  if (
    method === 'GET' &&
    /^\/workspace\/git\/(branches|diff|log)\/?$/.test(path)
  )
    return true;
  if (
    method === 'POST' &&
    /^\/workspaces\/.+\/git\/(checkout|branch|push|pull|commit|remote|remote\/remove)\/?$/.test(
      path,
    )
  )
    return true;
  if (
    method === 'POST' &&
    /^\/workspace\/git\/(checkout|branch|push|pull|commit)\/?$/.test(path)
  )
    return true;
  if (
    method === 'GET' &&
    /^\/workspaces\/.+\/github\/default-branch\/?$/.test(path)
  )
    return true;
  if (method === 'GET' && /^\/workspace\/github\/default-branch\/?$/.test(path))
    return true;
  if (
    method === 'POST' &&
    /^\/workspaces\/.+\/github\/prs\/create\/?$/.test(path)
  )
    return true;
  if (method === 'POST' && /^\/workspace\/github\/prs\/create\/?$/.test(path))
    return true;
  if (method === 'POST' && /^\/session\/[^/]+\/btw(?:\/stream)?\/?$/.test(path))
    return true;
  if (
    method === 'DELETE' &&
    /^\/session\/[^/]+\/btw\/stream\/[^/]+$/.test(path)
  )
    return true;
  if (method === 'GET' && /^\/file\/?$/.test(path)) return true;
  if (method === 'GET' && /^\/session\/[^/]+\/artifacts\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/session\/[^/]+\/transcript\/?$/.test(path)) {
    return true;
  }
  if (method === 'POST' && path === '/session') return true;
  if (
    path === '/standalone/sessions' &&
    (method === 'GET' || method === 'POST')
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    /^\/standalone\/sessions\/(archive|unarchive|delete)\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/standalone\/sessions\/[^/]+(?:\/export)?\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    /^\/standalone\/sessions\/[^/]+\/(load|resume|repair-directory)\/?$/.test(
      path,
    )
  ) {
    return true;
  }
  if (
    method === 'PATCH' &&
    /^\/standalone\/sessions\/[^/]+\/metadata\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'PATCH' &&
    (/^\/session\/[^/]+\/metadata\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/session\/[^/]+\/metadata\/?$/.test(path))
  ) {
    return true;
  }
  if (method === 'GET' && path === '/goals') return true;
  if (method === 'GET' && /^\/workspaces\/[^/]+\/goals\/?$/.test(path)) {
    return true;
  }
  if (
    (method === 'GET' || method === 'POST') &&
    /^\/session\/[^/]+\/goal\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    /^\/session\/[^/]+\/mid-turn-message\/?$/.test(path)
  ) {
    return true;
  }
  if (
    (method === 'GET' || method === 'DELETE') &&
    /^\/session\/[^/]+\/mid-turn-messages(?:\/[^/]+)?\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'POST' && /^\/permission\/[^/]+\/?$/.test(path)) return true;
  if (
    (method === 'GET' || method === 'DELETE') &&
    /^\/session\/[^/]+\/pending-prompts(?:\/[^/]+)?\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'GET' && /^\/session\/[^/]+\/events\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/session\/[^/]+\/status\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/session\/[^/]+\/stats\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/git\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/github\/prs\/?$/.test(path)) {
    return true;
  }
  if (
    method === 'POST' &&
    /^\/session\/[^/]+\/(load|resume|branch|prompt|permission\/[^/]+|model|config-option|approval-mode|heartbeat|cancel|detach)\/?$/.test(
      path,
    )
  ) {
    return true;
  }
  return (
    (method === 'GET' &&
      /^\/session\/[^/]+\/(context|supported-commands|tasks)\/?$/.test(path)) ||
    (method === 'GET' &&
      /^\/session\/[^/]+\/saved-workflows\/[^/]+\/?$/.test(path))
  );
}

// The remotes list lives on the scenario so the add/remove routes can
// mutate what later GETs (and later mutations) observe — the same contract
// the real daemon's fresh-list responses give the client.
//
// 日本語
// リモート一覧はシナリオ上に置く。こうすると追加/削除ルートが書き換えた内容を、後の
// GET（や後の変更操作）が観測できる。本物のデーモンが毎回最新の一覧を返すのと同じ契約。
// 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。初回呼び出しで
// 既定の origin リモートを 1 件入れ、以降は同じ配列を返し続ける。
function materializeRemotes(
  scenario: WebShellDaemonScenario,
): DaemonGitRemoteInfo[] {
  scenario.gitRemotes ??= [
    {
      name: 'origin',
      fetchUrl: 'https://example.com/o/r.git',
      pushUrl: 'https://example.com/o/r.git',
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    },
  ];
  return scenario.gitRemotes;
}

function plainRemote(name: string, url: string): DaemonGitRemoteInfo {
  return {
    name,
    fetchUrl: url,
    pushUrl: url,
    extraFetchUrls: 0,
    extraPushUrls: 0,
    promisor: false,
    customRefspec: false,
    otherSettings: 0,
  };
}

/** Directory listing the daemon answers with, for a requested prefix. （要求された接頭辞に対してデーモンが返すディレクトリ一覧） */
function pathSuggestionsPayload(
  scenario: WebShellDaemonScenario,
  prefix: string,
): Record<string, unknown> {
  const listed =
    scenario.pathSuggestions?.[prefix] ??
    scenario.pathSuggestions?.[prefix.replace(/\/+$/, '')] ??
    [];
  const base = !prefix || prefix.endsWith('/') ? prefix : `${prefix}/`;
  return {
    kind: 'workspace-path-suggestions',
    dir: prefix,
    sep: '/',
    suggestions: listed.map((name) => ({ name, path: `${base}${name}` })),
    truncated: false,
  };
}

/**
 * Registers a workspace and reports it, the way `POST /workspaces` does. Also
 * used by the proxy route, which registers on the target daemon's behalf.
 *
 * 日本語
 * `POST /workspaces` と同じように、ワークスペースを登録してその内容を返す。
 * 宛先デーモンの代わりに登録を行うプロキシルート（`/remote-workspaces`）からも使われる。
 */
function registerWorkspacePayload(
  scenario: WebShellDaemonScenario,
  body: unknown,
): Record<string, unknown> {
  const record = isRecord(body) ? body : {};
  const cwd = typeof record['cwd'] === 'string' ? record['cwd'] : '';
  const displayName =
    typeof record['displayName'] === 'string'
      ? record['displayName']
      : undefined;
  const workspace = {
    id: `e2e-${cwd.replace(/[^a-zA-Z0-9]+/g, '-')}`,
    cwd,
    ...(displayName ? { displayName } : {}),
    primary: false,
    trusted: true,
  };
  // Mutate the capability snapshot so the refresh the app performs right
  // after registering reports the new workspace, as the real daemon does.
  // （capabilities のスナップショットを書き換え、登録直後にアプリが行う再取得で
  // 新しいワークスペースが返るようにする。本物のデーモンと同じ挙動。）
  scenario.capabilities = {
    ...scenario.capabilities,
    workspaces: [...(scenario.capabilities.workspaces ?? []), workspace],
  };
  return { ...workspace, persisted: record['persist'] === true };
}

/** The proxy routes only forward to a plain HTTP(S) origin. （プロキシルートは素の HTTP(S) オリジンにしか転送しない） */
// 【補足】クエリで渡された宛先 URL を検証し、オリジン部分だけを返す。不正なら空文字
// （＝宛先なし）にして、呼び出し側で remote_unreachable 応答にする。
function daemonOriginParam(raw: string | null): string {
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function remoteUnreachable(): Record<string, unknown> {
  return {
    error: 'Failed to reach remote daemon',
    code: 'remote_unreachable',
  };
}

// 【補足】モックデーモンの本体。メソッドとパスの組み合わせごとに if 文で分岐し、
// scenario を読んで（または書き換えて）JSON 応答を返す。Express などのルーター無しで
// 素朴に並べているため長大だが、各分岐は独立している。
// 引数: route（Playwright の応答操作）、body（JSON 解析済みの要求本文）、
// searchParams（クエリ文字列）、resolvePeer（別オリジンのモックを引く関数。プロキシ用）。
// 本物のデーモン（packages/cli/src/serve 配下の HTTP サーバー）のエラー形式 `{ error, code }` や
// ステータスコードをできるだけ忠実に真似ることで、UI のエラー処理も検証できるようにしている。
async function handleDaemonRoute(
  route: Route,
  method: string,
  path: string,
  scenario: WebShellDaemonScenario,
  body: unknown,
  searchParams: URLSearchParams = new URLSearchParams(),
  resolvePeer?: (origin: string) => DaemonPeer | undefined,
): Promise<void> {
  // 【補足】サイドバーのワークスペース並び順の取得・保存。
  // workspaceOrderSaveError が true なら保存失敗（500）を返す。
  if (path === '/workspace-order') {
    if (method === 'POST') {
      if (scenario.workspaceOrderSaveError) {
        await json(
          route,
          {
            error: 'Failed to persist workspace order',
            code: 'workspace_registration_store_error',
          },
          500,
        );
        return;
      }
      scenario.workspaceOrder = getRecordValue(body, 'cwds') as string[];
    }
    await json(route, { cwds: scenario.workspaceOrder });
    return;
  }
  if (method === 'GET' && path === '/health') {
    await json(route, { status: 'ok' });
    return;
  }
  if (method === 'GET' && path === '/daemon/status') {
    // The overload pause hook polls GET /daemon/status?detail=summary at boot
    // and every 5 s. Serve a minimal healthy summary (omitting loadAdmission,
    // matching older daemons so no overload strip triggers unless a spec
    // overrides **/daemon/status* via Playwright's LIFO page.route). Without
    // this default, every spec falls through to Vite's proxy and logs 502s.
    //
    // 日本語
    // 過負荷時の一時停止フック（overload pause hook）は、起動時と 5 秒ごとに
    // GET /daemon/status?detail=summary をポーリングする。最小限の正常な要約を返す
    // （loadAdmission は省く。古いデーモンと同じ形なので、spec が Playwright の
    // LIFO（後に登録したものが優先）な page.route で **/daemon/status* を上書きしない限り
    // 過負荷の帯表示は出ない）。この既定が無いと、すべての spec が Vite のプロキシに
    // 流れて 502 のログを出してしまう。
    await json(route, {
      v: 1,
      detail: searchParams.get('detail') === 'full' ? 'full' : 'summary',
      generatedAt: new Date().toISOString(),
      status: 'ok',
      issues: [],
      daemon: {
        pid: 1,
        uptimeMs: 1000,
        mode: 'http-bridge',
        workspaceCwd: scenario.workspaceCwd,
        qwenCodeVersion: '0.0.0-e2e',
      },
      security: {
        tokenConfigured: false,
        requireAuth: false,
        loopbackBind: true,
        allowOriginConfigured: false,
        allowOriginMode: 'loopback',
        sessionShellCommandEnabled: true,
      },
      limits: {
        maxSessions: null,
        maxPendingPromptsPerSession: 5,
        eventRingSize: 8000,
        eventRingMaxBytes: 8 * 1024 * 1024,
        compactedReplayMaxBytes: 4 * 1024 * 1024,
        maxJournalEvents: 10000,
        maxJournalBytes: 8 * 1024 * 1024,
        channelIdleTimeoutMs: 0,
        sessionIdleTimeoutMs: 1800000,
        sessionPromptSettledCloseGraceMs: 0,
        maxTotalSessions: null,
      },
      runtime: {
        sessions: { active: 0 },
        permissions: { pending: 0, policy: 'first-responder' },
        channel: { live: true },
        process: {
          rss: 0,
          heapTotal: 0,
          heapUsed: 0,
          external: 0,
          arrayBuffers: 0,
        },
      },
    });
    return;
  }
  if (method === 'GET' && path === '/capabilities') {
    await json(route, scenario.capabilities);
    return;
  }
  if (method === 'GET' && path === '/brand') {
    // Always an empty brand, so the mock serves the built-in name and logo and
    // the visual baselines stay valid. A spec that needs a white-label shell
    // should give this a scenario field rather than loosening it here.
    //
    // 日本語
    // 常に空のブランド設定を返す。こうするとモックは組み込みの名前とロゴを表示し、
    // 見た目のベースライン（スクリーンショット）が有効なまま保たれる。ホワイトラベル版の
    // シェルが必要な spec は、ここを緩めるのではなく、シナリオにフィールドを追加すべき。
    await json(route, {});
    return;
  }
  if (method === 'GET' && path === '/auth/subscription') {
    // The shell reads the subscription config at boot. Keep it disabled unless
    // a spec opts in with its own route, so the read succeeds without reaching
    // the real network and without turning subscription UI on everywhere.
    //
    // 日本語
    // シェルは起動時にサブスクリプション設定を読む。spec が独自のルートで有効化しない限り
    // 無効のままにする。これで読み取りは実ネットワークに出ずに成功し、サブスクリプション用の
    // UI がすべてのテストで有効になることもない。
    await json(route, { enabled: false });
    return;
  }
  if (method === 'GET' && path === '/workspace-path-suggestions') {
    await json(
      route,
      pathSuggestionsPayload(scenario, searchParams.get('prefix') ?? ''),
    );
    return;
  }
  // The shell browses another computer through this daemon's proxy route, so
  // the forwarded request is served by — and recorded against — the mock
  // installed for the target origin.
  //
  // 日本語
  // シェルは別のコンピューターの中身を、このデーモンのプロキシルート経由で閲覧する。
  // そのため転送された要求は、宛先オリジン用にインストールされたモックが応答し、
  // そのモックの要求記録に残る。
  // 【補足】宛先が見つからない（未インストール・不正 URL）場合は 502 remote_unreachable。
  if (method === 'GET' && path === '/remote-workspace-path-suggestions') {
    const peer = resolvePeer?.(daemonOriginParam(searchParams.get('daemon')));
    if (!peer) {
      await json(route, remoteUnreachable(), 502);
      return;
    }
    peer.requests.push({
      method: 'GET',
      path: '/workspace-path-suggestions',
      body: null,
      headers: {},
    });
    await json(
      route,
      pathSuggestionsPayload(peer.scenario, searchParams.get('prefix') ?? ''),
    );
    return;
  }
  if (method === 'POST' && path === '/workspaces') {
    await json(route, registerWorkspacePayload(scenario, body));
    return;
  }
  // 【補足】リモートのコンピューターにワークスペースを登録するプロキシ。本物のデーモンが
  // 上流へ送るのと同じ本文（cwd / persist / displayName だけ）を組み立てて、宛先モックの
  // `POST /workspaces` として記録・処理する。
  if (method === 'POST' && path === '/remote-workspaces') {
    const record = isRecord(body) ? body : {};
    const peer = resolvePeer?.(
      daemonOriginParam(
        typeof record['daemon'] === 'string' ? record['daemon'] : '',
      ),
    );
    if (!peer || typeof record['cwd'] !== 'string' || !record['cwd']) {
      await json(route, remoteUnreachable(), 502);
      return;
    }
    const upstreamBody = {
      cwd: record['cwd'],
      ...(record['persist'] === true ? { persist: true } : {}),
      ...(typeof record['displayName'] === 'string'
        ? { displayName: record['displayName'] }
        : {}),
    };
    peer.requests.push({
      method: 'POST',
      path: '/workspaces',
      body: upstreamBody,
      headers: { 'content-type': 'application/json' },
    });
    await json(route, registerWorkspacePayload(peer.scenario, upstreamBody));
    return;
  }
  // 【補足】providersDelayMs を設定すると応答を遅らせ、読み込み中表示を検証できる。
  // providers を待機前に変数へ取っているので、待機中にシナリオが書き換わっても
  // 応答は要求受付時点の値になる。
  if (method === 'GET' && path === '/workspace/providers') {
    const providers = scenario.providers;
    if (scenario.providersDelayMs) {
      await new Promise((resolve) =>
        setTimeout(resolve, scenario.providersDelayMs),
      );
    }
    await json(route, providers);
    return;
  }
  if (method === 'GET' && path === '/workspace/skills') {
    await json(route, scenario.skills);
    return;
  }
  // Sidebar workspace overview facets, keyed by the workspace the route
  // names so two workspaces can answer differently. The qualified extensions
  // route answers with the workspace projection, not the manager's status
  // document.
  //
  // 日本語
  // サイドバーのワークスペース概要の各項目（facet）。ルートが指すワークスペースを
  // キーにしているので、2 つのワークスペースで別々の応答を返せる。ワークスペース指定付きの
  // extensions ルートは、拡張機能マネージャー用の状態ドキュメントではなく、
  // ワークスペース単位の射影（projection）を返す。
  // 【補足】既定値 → scenario.workspaceOverviews[cwd] の上書き、の順にマージする。
  const overviewMatch = path.match(
    /^\/workspaces\/([^/]+)\/(mcp|skills|extensions|memory|hooks)\/?$/,
  );
  if (method === 'GET' && overviewMatch) {
    const workspaceCwd = decodeURIComponent(overviewMatch[1] ?? '');
    const facet = overviewMatch[2];
    const overrides = scenario.workspaceOverviews[workspaceCwd] ?? {};
    if (facet === 'mcp') {
      await json(route, {
        ...workspaceMcp(scenario),
        workspaceCwd,
        ...(overrides.mcp ?? {}),
      });
    } else if (facet === 'skills') {
      await json(route, {
        ...scenario.skills,
        workspaceCwd,
        ...(overrides.skills ?? {}),
      });
    } else if (facet === 'extensions') {
      await json(route, {
        v: 1,
        workspaceId: workspaceCwd,
        workspaceCwd,
        trusted: true,
        desiredGeneration: 0,
        appliedGeneration: 0,
        extensions: [],
        ...(overrides.extensions ?? {}),
      });
    } else if (facet === 'memory') {
      await json(route, {
        v: 1,
        workspaceCwd,
        initialized: true,
        files: [],
        totalBytes: 0,
        fileCount: 0,
        ruleCount: 0,
        ...(overrides.memory ?? {}),
      });
    } else {
      await json(route, {
        v: 1,
        workspaceCwd,
        initialized: true,
        disabled: false,
        hooks: [],
        events: {},
        ...(overrides.hooks ?? {}),
      });
    }
    return;
  }
  if (method === 'GET' && path === '/workspace/hooks') {
    // The legacy primary-workspace route answers the same projection as the
    // scoped /workspaces/:cwd/hooks route above.
    // （旧来のプライマリワークスペース用ルートも、上のワークスペース指定付き
    // /workspaces/:cwd/hooks ルートと同じ射影を返す。）
    const overrides = scenario.workspaceOverviews[scenario.workspaceCwd] ?? {};
    await json(route, {
      v: 1,
      workspaceCwd: scenario.workspaceCwd,
      initialized: true,
      disabled: false,
      hooks: [],
      events: {},
      ...(overrides.hooks ?? {}),
    });
    return;
  }
  if (method === 'GET' && path === '/workspace/settings') {
    await json(route, scenario.settings);
    return;
  }
  if (method === 'POST' && path === '/workspace/settings') {
    await json(route, {
      key: getRecordValue(body, 'key') ?? 'unknown',
      scope: getRecordValue(body, 'scope') ?? 'workspace',
      value: getRecordValue(body, 'value'),
      requiresRestart: false,
    });
    return;
  }
  if (method === 'GET' && path === '/workspace/models') {
    await json(route, { models: [] });
    return;
  }
  if (method === 'DELETE' && path === '/workspace/models') {
    await json(route, { removed: true, clearedActiveModel: false });
    return;
  }
  if (method === 'GET' && path === '/workspace/tools') {
    await json(route, workspaceTools(scenario));
    return;
  }
  if (method === 'GET' && path === '/workspace/extensions') {
    await json(route, scenario.extensions);
    return;
  }
  if (method === 'GET' && path === '/workspace/extensions/operations') {
    // The manager polls in-flight operations on mount. Defaults to an idle
    // (empty) list so the capture has no error banner; a scenario can seed
    // `extensionOperations` to preview an in-progress install/update.
    //
    // 日本語
    // 拡張機能マネージャーは表示（mount）時に実行中の操作をポーリングする。既定は待機中
    // （空）の一覧なので、キャプチャにエラーバナーは出ない。シナリオは `extensionOperations`
    // に値を入れて、インストール/更新が進行中の表示を確認できる。
    await json(route, scenario.extensionOperations);
    return;
  }
  if (method === 'POST' && path === '/workspace/extensions/check-updates') {
    // The manager kicks off an update check on mount. Defaults to "no updates
    // available", overridable via the scenario's `extensionUpdateCheck`.
    // （マネージャーは表示時に更新確認を始める。既定は「更新なし」で、
    // シナリオの `extensionUpdateCheck` で上書きできる。）
    await json(route, scenario.extensionUpdateCheck);
    return;
  }
  if (method === 'GET' && path === '/workspace/mcp') {
    await json(route, workspaceMcp(scenario));
    return;
  }
  if (method === 'GET' && path === '/workspace/voice') {
    await json(route, workspaceVoice(scenario));
    return;
  }
  if (method === 'GET' && /^\/file\/?$/.test(path)) {
    const filePath = searchParams.get('path') ?? '';
    const content = scenario.workspaceFiles[filePath];
    if (content === undefined) {
      await json(route, { error: `No such file: ${filePath}` }, 404);
      return;
    }
    await json(route, workspaceFile(filePath, content));
    return;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/voice\/?$/.test(path)) {
    await json(route, workspaceVoice(scenario));
    return;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/providers\/?$/.test(path)) {
    const providers = scenario.providers;
    if (scenario.providersDelayMs) {
      await new Promise((resolve) =>
        setTimeout(resolve, scenario.providersDelayMs),
      );
    }
    await json(route, providers);
    return;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/settings\/?$/.test(path)) {
    await json(route, scenario.settings);
    return;
  }
  if (method === 'POST' && /^\/workspaces\/[^/]+\/settings\/?$/.test(path)) {
    await json(route, {
      key: getRecordValue(body, 'key') ?? 'unknown',
      scope: getRecordValue(body, 'scope') ?? 'workspace',
      value: getRecordValue(body, 'value'),
      requiresRestart: false,
    });
    return;
  }
  if (method === 'GET' && /^\/workspace\/mcp\/[^/]+\/tools\/?$/.test(path)) {
    const serverName = decodeURIComponent(path.split('/')[3] ?? 'server');
    await json(route, workspaceMcpTools(scenario, serverName));
    return;
  }
  if (
    method === 'GET' &&
    /^\/workspace\/mcp\/[^/]+\/resources\/?$/.test(path)
  ) {
    const serverName = decodeURIComponent(path.split('/')[3] ?? 'server');
    await json(route, workspaceMcpResources(scenario, serverName));
    return;
  }
  // 【補足】live-state は「今動いている」セッションだけ（接続クライアントあり・応答生成中・
  // 権限待ち・ユーザーへの質問待ち）を軽量な形で返す。サイドバーの状態バッジ更新用。
  const workspaceSessionsRoute = matchWorkspaceSessionsRoute(path);
  if (method === 'GET' && workspaceSessionsRoute?.liveState) {
    const { workspaceCwd } = workspaceSessionsRoute;
    await json(route, {
      v: 1,
      catalogVersion: scenario.sessionCatalogVersion,
      sessions: scenario.sessions
        .filter((session) => session.workspaceCwd === workspaceCwd)
        .filter(
          (session) =>
            (session.clientCount ?? 0) > 0 ||
            session.hasActivePrompt === true ||
            session.isWaitingForPermission === true ||
            session.isWaitingForUserQuestion === true,
        )
        .map((session) => ({
          sessionId: session.sessionId,
          clientCount: session.clientCount ?? 0,
          hasActivePrompt: session.hasActivePrompt ?? false,
          isWaitingForPermission: session.isWaitingForPermission ?? false,
          isWaitingForUserQuestion: session.isWaitingForUserQuestion ?? false,
        })),
    });
    return;
  }
  if (
    method === 'GET' &&
    (/^\/workspace\/.+\/sessions\/search\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/sessions\/search\/?$/.test(path))
  ) {
    // Content search scans transcript bodies server-side; scenarios don't
    // model those, so answer with no hits and let the client fall back to
    // its local title/id/git filter.
    //
    // 日本語
    // 本文検索は、サーバー側でトランスクリプトの本文を走査する。シナリオはそこまで
    // モデル化していないので、ヒット 0 件を返し、クライアント側のタイトル/ID/git による
    // ローカル絞り込みに任せる。
    await json(route, { results: [] });
    return;
  }
  // 【補足】セッション一覧。本物と同じく `group` は `view=organized` と併用必須で、
  // 違反すれば 400 invalid_session_group_filter を返す。
  if (method === 'GET' && workspaceSessionsRoute) {
    const { workspaceCwd } = workspaceSessionsRoute;
    if (searchParams.has('group') && searchParams.get('view') !== 'organized') {
      await json(
        route,
        {
          error: '`group` requires `view=organized`',
          code: 'invalid_session_group_filter',
        },
        400,
      );
      return;
    }
    await json(route, {
      sessions: filterScenarioSessions(scenario, searchParams, workspaceCwd),
    });
    return;
  }
  if (
    method === 'GET' &&
    (/^\/workspace\/.+\/session-groups\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/session-groups\/?$/.test(path))
  ) {
    const catalog: DaemonSessionGroupCatalog = {
      groups: scenario.sessionGroups,
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    };
    await json(route, catalog);
    return;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/channel-types\/?$/.test(path)
  ) {
    await json(route, scenario.channelTypes);
    return;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/channels\/?$/.test(path)) {
    await json(route, scenario.channels);
    return;
  }
  // 【補足】チャネル（外部チャットとの連携）のペアリング要求の一覧取得と承認。
  // 承認時はコードを大文字化して照合し、要求一覧から取り除いた上で、対象がグループなら
  // pairingGroupApprovals、個人なら pairingApprovals に ID を追加する（Set で重複排除）。
  const pairingMatch = path.match(
    /^\/workspaces\/[^/]+\/channels\/([^/]+)\/pairing-requests(\/approve)?\/?$/,
  );
  if (pairingMatch) {
    const name = decodeURIComponent(pairingMatch[1]);
    const requests = scenario.pairingRequests[name] ?? [];
    if (method === 'GET' && !pairingMatch[2]) {
      await json(route, { requests });
      return;
    }
    if (method === 'POST' && pairingMatch[2]) {
      const code = String(getRecordValue(body, 'code') ?? '').toUpperCase();
      const approved = requests.find((request) => request.code === code);
      if (!approved) {
        await json(route, { error: 'Pairing request not found.' }, 404);
        return;
      }
      const remaining = requests.filter((request) => request.code !== code);
      scenario.pairingRequests = {
        ...scenario.pairingRequests,
        [name]: remaining,
      };
      if (approved.subject?.type === 'group') {
        scenario.pairingGroupApprovals = {
          ...scenario.pairingGroupApprovals,
          [name]: Array.from(
            new Set([
              ...(scenario.pairingGroupApprovals[name] ?? []),
              approved.subject.id,
            ]),
          ),
        };
      } else {
        scenario.pairingApprovals = {
          ...scenario.pairingApprovals,
          [name]: Array.from(
            new Set([
              ...(scenario.pairingApprovals[name] ?? []),
              approved.senderId,
            ]),
          ),
        };
      }
      await json(route, { approved, requests: remaining });
      return;
    }
  }
  const pairingApprovalsMatch = path.match(
    /^\/workspaces\/[^/]+\/channels\/([^/]+)\/pairing-approvals\/?$/,
  );
  if (pairingApprovalsMatch) {
    const name = decodeURIComponent(pairingApprovalsMatch[1]);
    const senderIds = scenario.pairingApprovals[name] ?? [];
    const groupIds = scenario.pairingGroupApprovals[name] ?? [];
    if (method === 'GET') {
      await json(route, { senderIds, groupIds });
      return;
    }
    if (method === 'DELETE') {
      const senderId = String(getRecordValue(body, 'senderId') ?? '');
      const groupId = String(getRecordValue(body, 'groupId') ?? '');
      const known = senderId
        ? senderIds.includes(senderId)
        : groupIds.includes(groupId);
      if (!known) {
        await json(
          route,
          {
            error: 'Pairing approval was not found.',
            code: 'channel_pairing_approval_not_found',
          },
          404,
        );
        return;
      }
      const remainingSenders = senderId
        ? senderIds.filter((item) => item !== senderId)
        : senderIds;
      const remainingGroups =
        groupId && !senderId
          ? groupIds.filter((item) => item !== groupId)
          : groupIds;
      scenario.pairingApprovals = {
        ...scenario.pairingApprovals,
        [name]: remainingSenders,
      };
      scenario.pairingGroupApprovals = {
        ...scenario.pairingGroupApprovals,
        [name]: remainingGroups,
      };
      await json(route, {
        revoked: senderId || groupId,
        senderIds: remainingSenders,
        groupIds: remainingGroups,
      });
      return;
    }
  }
  // 【補足】チャネル設定の更新（PUT）と削除（DELETE）。楽観的排他制御（optimistic locking）
  // として、本文の expectedRevision が現在の revision と一致しなければ 409 を返す
  // （Java の JPA の @Version と同じ考え方）。成功時は revision を進める。
  // secrets は値そのものを保存せず、`present: true` の印だけを残す（本物も秘密値を返さない）。
  const channelMutationMatch = path.match(
    /^\/workspaces\/[^/]+\/channels\/([^/]+)\/?$/,
  );
  if (channelMutationMatch && (method === 'PUT' || method === 'DELETE')) {
    const name = decodeURIComponent(channelMutationMatch[1]);
    if (
      !isRecord(body) ||
      body['expectedRevision'] !== scenario.channels.revision
    ) {
      await json(route, { error: 'Channel settings changed.' }, 409);
      return;
    }
    const revision = nextRevision(scenario.channels.revision);
    if (method === 'DELETE') {
      const instances = { ...scenario.channels.instances };
      delete instances[name];
      scenario.channels = { revision, instances };
      await json(route, {
        snapshot: scenario.channels,
        instance: {
          name,
          config: {},
          secrets: {},
          startsWithServe: false,
          runtime: { state: 'stopped' },
        },
      });
      return;
    }
    if (!isRecord(body['config'])) {
      await badRequest(route, 'Invalid Channel configuration.');
      return;
    }
    const previous = scenario.channels.instances[name];
    const secrets = { ...(previous?.secrets ?? {}) };
    if (isRecord(body['secrets'])) {
      for (const [key, update] of Object.entries(body['secrets'])) {
        if (!isRecord(update)) continue;
        if (update['operation'] === 'clear') {
          delete secrets[key];
        } else if (update['operation'] === 'replace') {
          secrets[key] = { present: true, source: 'literal' };
        }
      }
    }
    const instance = {
      name,
      config: body['config'],
      secrets,
      startsWithServe: previous?.startsWithServe ?? false,
      runtime: previous?.runtime ?? ({ state: 'stopped' } as const),
    };
    scenario.channels = {
      revision,
      instances: { ...scenario.channels.instances, [name]: instance },
    };
    await json(route, { snapshot: scenario.channels, instance });
    return;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/git\/?$/.test(path)) {
    await json(
      route,
      scenario.gitStatus ?? {
        v: 2,
        workspaceCwd: scenario.workspaceCwd,
        branch: null,
      },
    );
    return;
  }
  if (method === 'POST' && /^\/workspaces\/[^/]+\/open\/?$/.test(path)) {
    await json(route, { kind: 'workspace-local-open', opened: true });
    return;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/github\/prs\/?$/.test(path)) {
    await json(
      route,
      scenario.gitHubPrs ?? {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        available: true,
        pullRequests: [],
      },
    );
    return;
  }
  if (
    method === 'GET' &&
    /^\/(workspaces\/.+\/|workspace\/)?git\/branches\/?$/.test(path)
  ) {
    await json(
      route,
      scenario.gitBranches ?? {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        available: true,
        local: [
          {
            name: 'main',
            isHead: false,
            ahead: 0,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
          {
            name: 'feat/demo',
            isHead: true,
            ahead: 3,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
        ],
        remote: [
          {
            name: 'origin/main',
            isHead: false,
            ahead: 0,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
          {
            name: 'origin/develop',
            isHead: false,
            ahead: 0,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
          {
            name: 'upstream/main',
            isHead: false,
            ahead: 0,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
        ],
        tags: [{ name: 'v1.0.0', date: 0, subject: 'Release 1.0' }],
        recent: ['main', 'develop'],
        head: 'feat/demo',
        detached: false,
      },
    );
    return;
  }
  if (
    method === 'GET' &&
    /^\/(workspaces\/.+\/|workspace\/)?git\/diff\/?$/.test(path)
  ) {
    await json(
      route,
      scenario.gitDiff ?? {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        available: true,
        files: [
          {
            path: 'src/foo.ts',
            added: 10,
            removed: 3,
            isBinary: false,
            isUntracked: false,
            isDeleted: false,
          },
          {
            path: 'src/bar.ts',
            added: 5,
            removed: 0,
            isBinary: false,
            isUntracked: true,
            isDeleted: false,
          },
        ],
      },
    );
    return;
  }
  if (
    method === 'GET' &&
    /^\/(workspaces\/.+\/|workspace\/)?git\/log\/?$/.test(path)
  ) {
    await json(
      route,
      scenario.gitLog ?? {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        available: true,
        entries: [
          {
            sha: 'abc1234',
            shortSha: 'abc1234',
            subject: 'feat: add branch picker',
            authorName: 'dev',
            authorEmail: 'dev@example.com',
            authorDate: 0,
            refs: 'HEAD -> feat/demo',
            parents: [],
          },
          {
            sha: 'def5678',
            shortSha: 'def5678',
            subject: 'fix: resolve session per workspace',
            authorName: 'dev',
            authorEmail: 'dev@example.com',
            authorDate: 0,
            parents: [],
          },
        ],
        hasMore: false,
      },
    );
    return;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/git\/remotes\/?$/.test(path)) {
    await json(route, {
      v: 1,
      workspaceCwd: scenario.workspaceCwd,
      available: true,
      remotes: materializeRemotes(scenario),
    });
    return;
  }
  // 【補足】リモートの追加（.../git/remote）と削除（.../git/remote/remove）。
  // materializeRemotes() が返すシナリオ上の配列を直接 push/splice するので、
  // 次の GET .../git/remotes に結果が反映される。存在しない削除は 404、重複追加は 409。
  if (
    method === 'POST' &&
    /^\/workspaces\/.+\/git\/remote(?:\/remove)?\/?$/.test(path)
  ) {
    const remotes = materializeRemotes(scenario);
    const name =
      body && typeof body === 'object' && 'name' in body
        ? String(body.name)
        : '';
    if (path.includes('/remote/remove')) {
      const index = remotes.findIndex((r) => r.name === name);
      if (index === -1) {
        await json(
          route,
          {
            error: 'no_such_remote',
            message: `error: No such remote: '${name}'`,
          },
          404,
        );
        return;
      }
      remotes.splice(index, 1);
    } else {
      const url =
        body && typeof body === 'object' && 'url' in body
          ? String(body.url)
          : '';
      if (remotes.some((r) => r.name === name)) {
        await json(
          route,
          {
            error: 'remote_already_exists',
            message: `error: remote ${name} already exists.`,
          },
          409,
        );
        return;
      }
      remotes.push(plainRemote(name, url));
    }
    await json(route, {
      v: 1,
      workspaceCwd: scenario.workspaceCwd,
      remotes,
    });
    return;
  }
  if (
    method === 'POST' &&
    /^\/(workspaces\/.+\/|workspace\/)?git\/(checkout|branch|push|pull|commit)\/?$/.test(
      path,
    )
  ) {
    // 【補足】パスの末尾（checkout / branch / push / pull / commit）で応答を分ける。
    // checkout は gitCheckoutDirty が true で stash/force 指定が無ければ、本物の git と
    // 同じ文言の 409 dirty_working_tree を返す。
    const action = path.replace(/\/$/, '').split('/').pop();
    if (action === 'commit') {
      await json(route, { sha: 'abc1234', subject: 'test commit' });
    } else if (action === 'checkout') {
      const checkoutBody = (body ?? {}) as Record<string, unknown>;
      if (
        scenario.gitCheckoutDirty &&
        checkoutBody['stash'] !== true &&
        checkoutBody['force'] !== true
      ) {
        await json(
          route,
          {
            error: 'dirty_working_tree',
            message:
              'error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt\nPlease commit your changes or stash them before you switch branches.\nAborting',
          },
          409,
        );
        return;
      }
      await json(route, {
        branch: 'feat/demo',
        detached: false,
        ...(checkoutBody['stash'] === true
          ? { stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0' }
          : {}),
      });
    } else if (action === 'branch') {
      await json(route, { branch: 'feat/demo', detached: false });
    } else {
      await json(route, { success: true, output: '' });
    }
    return;
  }
  if (
    method === 'GET' &&
    /^\/(workspaces\/.+\/|workspace\/)?github\/default-branch\/?$/.test(path)
  ) {
    await json(route, { branch: 'origin/main' });
    return;
  }
  if (
    method === 'POST' &&
    /^\/(workspaces\/.+\/|workspace\/)?github\/prs\/create\/?$/.test(path)
  ) {
    await json(
      route,
      { url: 'https://github.com/example/repo/pull/42', number: 42 },
      201,
    );
    return;
  }
  // 【補足】btw（by the way: 作業中のエージェントに割り込まずに聞く脇道の質問）の
  // ストリーミング版。SSE の `answer` と `done` の 2 イベントを、一括の応答本文として返す
  // （こちらは短いので sseTransport を使わず route.fulfill で十分）。
  if (method === 'POST' && /^\/session\/[^/]+\/btw\/stream\/?$/.test(path)) {
    const requestId = (body as Record<string, unknown>)['requestId'];
    const answer = scenario.btwAnswer ?? 'A side answer.';
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: ['answer', 'done']
        .map(
          (type) =>
            `event: ${type}\ndata: ${JSON.stringify({ v: 1, type, requestId, answer })}\n\n`,
        )
        .join(''),
    });
    return;
  }
  if (
    method === 'DELETE' &&
    /^\/session\/[^/]+\/btw\/stream\/[^/]+$/.test(path)
  ) {
    await route.fulfill({ status: 204 });
    return;
  }
  if (method === 'POST' && /^\/session\/[^/]+\/btw\/?$/.test(path)) {
    await json(route, {
      sessionId: path.split('/')[2],
      answer:
        scenario.btwAnswer ??
        'feat(web-shell): add git branch picker and commit dialog\n\n## What this PR does\nAdds branch picker, commit dialog, and create PR flow to the web shell.\n\n## Why it is needed\nCompletes the git workflow in the browser.',
    });
    return;
  }
  // 【補足】スタンドアロンセッション（ワークスペース＝プロジェクトに属さないセッション）
  // の一覧（GET、archiveState で有効/アーカイブ済みを切り替え）と作成（POST）。
  // standaloneCreateError を設定すると作成を失敗させられる。既存 ID なら作り直さず返す。
  if (path === '/standalone/sessions') {
    if (method === 'GET') {
      const archiveState = searchParams.get('archiveState') ?? 'active';
      await json(route, {
        sessions: scenario.standaloneSessions.filter((session) =>
          archiveState === 'archived'
            ? session.isArchived === true
            : session.isArchived !== true,
        ),
      });
      return;
    }
    if (scenario.standaloneCreateError) {
      await json(
        route,
        {
          code: scenario.standaloneCreateError.code,
          message: scenario.standaloneCreateError.message,
        },
        scenario.standaloneCreateError.status,
      );
      return;
    }
    const sessionId = readStringField(body, 'sessionId');
    if (!sessionId) {
      await badRequest(route, 'Standalone sessionId is required.');
      return;
    }
    let summary = scenario.standaloneSessions.find(
      (session) => session.sessionId === sessionId,
    );
    if (!summary) {
      summary = standaloneSummary(scenario, sessionId);
      scenario.standaloneSessions.unshift(summary);
    }
    await json(route, standaloneSessionEnvelope(scenario, summary, false), 201);
    return;
  }

  // 【補足】スタンドアロンセッションの一括アーカイブ/解除/削除。本物と同じく、
  // 見つからない ID は notFound、すでに目的の状態のものは alreadyArchived /
  // alreadyActive に振り分けて返す。
  const standaloneBatchMatch = path.match(
    /^\/standalone\/sessions\/(archive|unarchive|delete)\/?$/,
  );
  if (method === 'POST' && standaloneBatchMatch) {
    const action = standaloneBatchMatch[1];
    const sessionIds = readStringArrayField(body, 'sessionIds');
    const found = sessionIds.filter((sessionId) =>
      scenario.standaloneSessions.some(
        (session) => session.sessionId === sessionId,
      ),
    );
    const notFound = sessionIds.filter(
      (sessionId) => !found.includes(sessionId),
    );
    if (action === 'delete') {
      scenario.standaloneSessions = scenario.standaloneSessions.filter(
        (session) => !found.includes(session.sessionId),
      );
      await json(route, {
        removed: found,
        notFound,
        errors: [],
        fileCleanupPending: [],
      });
      return;
    }
    const targetArchived = action === 'archive';
    const changed: string[] = [];
    const unchanged: string[] = [];
    scenario.standaloneSessions = scenario.standaloneSessions.map((session) => {
      if (!found.includes(session.sessionId)) return session;
      if (Boolean(session.isArchived) === targetArchived) {
        unchanged.push(session.sessionId);
        return session;
      }
      changed.push(session.sessionId);
      return { ...session, isArchived: targetArchived, updatedAt: now };
    });
    await json(
      route,
      action === 'archive'
        ? {
            archived: changed,
            alreadyArchived: unchanged,
            notFound,
            errors: [],
          }
        : {
            unarchived: changed,
            alreadyActive: unchanged,
            notFound,
            errors: [],
          },
    );
    return;
  }

  // 【補足】個別のスタンドアロンセッションに対する操作（取得、load/resume、
  // 作業ディレクトリ修復、表示名変更、HTML エクスポート）。
  const standaloneMatch = path.match(
    /^\/standalone\/sessions\/([^/]+)(?:\/(load|resume|repair-directory|metadata|export))?\/?$/,
  );
  if (standaloneMatch) {
    const sessionId = decodeURIComponent(standaloneMatch[1]);
    const action = standaloneMatch[2];
    const index = scenario.standaloneSessions.findIndex(
      (session) => session.sessionId === sessionId,
    );
    const summary = scenario.standaloneSessions[index];
    if (!summary) {
      await json(
        route,
        {
          code: 'standalone_session_not_found',
          message: `Standalone session ${sessionId} was not found.`,
        },
        404,
      );
      return;
    }
    if (method === 'GET' && !action) {
      await json(route, summary);
      return;
    }
    if (method === 'POST' && (action === 'load' || action === 'resume')) {
      await json(route, restoredStandaloneSessionEnvelope(scenario, summary));
      return;
    }
    if (method === 'POST' && action === 'repair-directory') {
      await json(route, {
        sessionId,
        projectlessOutputDirectory: standaloneOutputDirectory(sessionId),
        workingDirectory: { state: 'ready' },
      });
      return;
    }
    if (method === 'PATCH' && action === 'metadata') {
      const displayName = readStringField(body, 'displayName') ?? '';
      scenario.standaloneSessions[index] = {
        ...summary,
        displayName,
        updatedAt: now,
      };
      await json(route, { sessionId, displayName });
      return;
    }
    if (method === 'GET' && action === 'export') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        headers: {
          'access-control-allow-origin': '*',
          'content-disposition': `attachment; filename="${sessionId}.html"`,
        },
        body: `<p>${summary.displayName ?? sessionId}</p>`,
      });
      return;
    }
  }
  const sessionMetadataMatch =
    path.match(/^\/session\/([^/]+)\/metadata\/?$/) ??
    path.match(/^\/workspaces\/([^/]+)\/session\/([^/]+)\/metadata\/?$/);
  if (method === 'PATCH' && sessionMetadataMatch) {
    // The workspace-scoped route resolves the session INSIDE the named
    // workspace; mirror that ownership rule so a wrong-workspace write
    // fails here like it does in production. A workspace segment that
    // cannot be decoded fails closed (workspace_mismatch), not as an
    // unscoped route.
    //
    // 日本語
    // ワークスペース指定付きのルートは、指定されたワークスペースの「中で」セッションを
    // 解決する。この所有関係の規則をなぞり、別ワークスペースへの書き込みが本番と同じく
    // ここで失敗するようにする。デコードできないワークスペース部分は、ワークスペース指定なしの
    // ルートとして扱うのではなく、安全側に倒して（fail closed）workspace_mismatch で失敗させる。
    const isWorkspaceRoute = sessionMetadataMatch[2] !== undefined;
    const workspaceSegment = isWorkspaceRoute
      ? decodeRouteSegment(sessionMetadataMatch[1])
      : undefined;
    const sessionId = decodeRouteSegment(
      sessionMetadataMatch[2] ?? sessionMetadataMatch[1],
    );
    const index =
      sessionId === undefined
        ? -1
        : scenario.sessions.findIndex(
            (session) => session.sessionId === sessionId,
          );
    if (index < 0) {
      await json(
        route,
        {
          code: 'session_not_found',
          message: `Session ${sessionId ?? ''} was not found.`,
        },
        404,
      );
      return;
    }
    if (
      isWorkspaceRoute &&
      (workspaceSegment === undefined ||
        scenario.sessions[index].workspaceCwd !== workspaceSegment)
    ) {
      await json(
        route,
        {
          code: 'workspace_mismatch',
          message: `Session ${sessionId} does not belong to the named workspace.`,
        },
        400,
      );
      return;
    }
    const summary = scenario.sessions[index];
    const initialDisplayName = readStringField(body, 'initialDisplayName');
    const displayName =
      readStringField(body, 'displayName') ??
      (summary.displayName?.trim() ? undefined : initialDisplayName);
    const prInput = getRecordValue(body, 'pr');
    let prs = summary.prs ?? [];
    if (prInput !== undefined) {
      // Mirror the real route's parseSessionPrBody: an invalid pr is a 400
      // invalid_metadata, not a payload the mock silently accepts.
      // （本物のルートの parseSessionPrBody をなぞる。不正な pr はモックが黙って
      // 受け入れるのではなく、400 invalid_metadata にする。）
      // 【補足】検証内容: number は正の整数、url は http(s) で 2048 文字以内かつ
      // 制御文字（コード 0〜31 と 127）を含まない、state/role は許可された値のみ。
      const pr = isRecord(prInput) ? prInput : null;
      const number = pr?.['number'];
      const url = pr?.['url'];
      const state = pr?.['state'];
      const role = pr?.['role'];
      if (
        pr === null ||
        typeof number !== 'number' ||
        !Number.isInteger(number) ||
        number <= 0 ||
        typeof url !== 'string' ||
        url.length > 2048 ||
        !/^https?:\/\//i.test(url) ||
        Array.from(url).some((character) => {
          const code = character.charCodeAt(0);
          return code <= 31 || code === 127;
        }) ||
        (state !== undefined &&
          state !== 'open' &&
          state !== 'merged' &&
          state !== 'closed') ||
        (role !== undefined &&
          role !== null &&
          role !== 'review' &&
          role !== 'verify' &&
          role !== 'fix')
      ) {
        await json(
          route,
          {
            // The real route answers { error, code, field } and the SDK reads
            // `error` first; keep the same shape AND the route's verbatim text
            // so a test asserting the production body is written against the
            // route, not a fixture paraphrase.
            // （本物のルートは { error, code, field } を返し、SDK は `error` を優先して
            // 読む。同じ形だけでなくルートの文言もそのまま保ち、本番の応答本文を検証する
            // テストが、フィクスチャの言い換えではなくルートそのものに対して書かれるようにする。）
            error:
              '`pr` must be an object with a positive integer `number` and an http(s) `url` of at most 2048 characters, without control characters, an optional `state` that is one of `open`, `merged`, or `closed`, and an optional `role` that is one of `review`, `verify`, `fix`, or null to clear',
            code: 'invalid_metadata',
            field: 'pr',
          },
          400,
        );
        return;
      }
      // Mirror upsertSessionPr's merge: an omitted state/role preserves the
      // known entry's value (matched by number AND url), and role:null clears.
      // The route matches on the canonical URL; the fixture uses exact equality
      // because the bind URLs here are already canonical. A different URL is a
      // different PR and carries nothing across (no known entry matches).
      //
      // 日本語
      // upsertSessionPr のマージ処理をなぞる。state/role が省略されたら、既知の項目
      // （number と url の両方で一致するもの）の値を保持する。role:null は値を消す。
      // 本物のルートは正規化（canonical）した URL で照合するが、ここで紐づける URL は
      // すでに正規化済みなので、フィクスチャは完全一致で比較する。URL が違えば別の PR とみなし、
      // 何も引き継がない（一致する既知の項目が無いため）。
      // 【補足】最後に同じ number の古い項目を除いてから新しい項目を末尾に追加する（upsert）。
      const known = prs.find((p) => p.number === number && p.url === url);
      const mergedState =
        state === 'open' || state === 'merged' || state === 'closed'
          ? state
          : known?.state;
      const mergedRole =
        role === undefined
          ? known?.role
          : role === 'review' || role === 'verify' || role === 'fix'
            ? role
            : undefined;
      const entry = {
        number,
        url,
        ...(mergedState ? { state: mergedState } : {}),
        ...(mergedRole ? { role: mergedRole } : {}),
      };
      prs = [...prs.filter((p) => p.number !== number), entry];
    }
    scenario.sessions[index] = {
      ...summary,
      ...(displayName !== undefined ? { displayName } : {}),
      prs,
      updatedAt: now,
    };
    await json(route, {
      sessionId,
      ...(displayName !== undefined
        ? { displayName }
        : initialDisplayName !== undefined
          ? { displayName: summary.displayName }
          : {}),
      prs,
    });
    return;
  }
  // 【補足】セッションの作成/割り当て。cwd が無いかプライマリなら既存のプライマリ
  // セッションを返す。それ以外は登録済み・信頼済みのワークスペースか検証した上で、
  // sess-alloc-N という新しいセッションを allocatedSessions に追加する。
  if (method === 'POST' && path === '/session') {
    const cwd = readStringField(body, 'cwd');
    // The primary keeps ONE snapshot (scenario.goalSnapshot) on both listing
    // surfaces, so a primary-targeted allocation returns the primary session
    // rather than a second copy that could disagree with it.
    // （プライマリは両方の一覧経路で 1 つのスナップショット（scenario.goalSnapshot）だけを
    // 持つ。そのためプライマリ宛ての割り当ては、食い違いうる 2 つ目の複製ではなく
    // プライマリのセッションそのものを返す。）
    const primaryCwd =
      (scenario.capabilities.workspaces ?? []).find((w) => w.primary)?.cwd ??
      scenario.workspaceCwd;
    if (
      cwd === undefined ||
      cwd === scenario.workspaceCwd ||
      cwd === primaryCwd
    ) {
      await json(route, sessionEnvelope(scenario, { attached: false }));
      return;
    }
    // Mirror the real daemon: a session is allocated IN the requested
    // workspace, with its own id and goal snapshot — not the primary's.
    // （本物のデーモンをなぞる。セッションは要求されたワークスペースの「中に」、
    // プライマリのものではない独自の ID とゴールスナップショットを持って割り当てられる。）
    const ws = (scenario.capabilities.workspaces ?? []).find(
      (w) => w.cwd === cwd,
    );
    if (!ws) {
      await json(
        route,
        {
          error:
            'Workspace mismatch: daemon is bound to the registered workspaces; none matched the requested workspace.',
          code: 'workspace_mismatch',
        },
        400,
      );
      return;
    }
    if (!ws.trusted) {
      await json(
        route,
        { error: 'Workspace is not trusted.', code: 'untrusted_workspace' },
        403,
      );
      return;
    }
    const sessionId = `sess-alloc-${scenario.allocatedSessions.length + 1}`;
    scenario.allocatedSessions.push({
      sessionId,
      workspaceCwd: cwd,
      displayName: null,
      snapshot: { v: 2, goal: null, activity: 'idle' },
    });
    await json(route, {
      sessionId,
      workspaceCwd: cwd,
      attached: false,
      clientId: scenario.clientId,
      createdAt: now,
      hasActivePrompt: false,
    });
    return;
  }
  const workspaceGoalsMatch = path.match(/^\/workspaces\/([^/]+)\/goals\/?$/);
  if (method === 'GET' && workspaceGoalsMatch) {
    const selector = decodeURIComponent(workspaceGoalsMatch[1]!);
    // Gate on registration and trust like the real route, not on map
    // membership: an advertised workspace with no goals lists empty, and an
    // untrusted one is rejected even if the fixture gave it goals.
    // （本物のルートと同じく、マップに含まれるかではなく登録と信頼状態で可否を判定する。
    // 広告済みでゴールの無いワークスペースは空の一覧になり、未信頼のワークスペースは
    // フィクスチャがゴールを与えていても拒否される。）
    const ws = (scenario.capabilities.workspaces ?? []).find(
      (w) => w.id === selector || w.cwd === selector,
    );
    if (!ws) {
      await json(
        route,
        {
          error:
            'Workspace mismatch: the requested workspace is not registered with this daemon.',
          code: 'workspace_mismatch',
        },
        400,
      );
      return;
    }
    if (!ws.trusted) {
      await json(
        route,
        { error: 'Workspace is not trusted.', code: 'untrusted_workspace' },
        403,
      );
      return;
    }
    // The primary workspace derives from scenario.goalSnapshot on BOTH
    // surfaces (the real daemon reads one runtime); a map entry keyed by the
    // primary id is ignored so the two listings can never disagree.
    // （プライマリワークスペースは両方の経路で scenario.goalSnapshot から導出する
    // （本物のデーモンは 1 つのランタイムを読むため）。プライマリ ID をキーにした
    // マップ項目は無視し、2 つの一覧が食い違わないようにする。）
    // 【補足】project() はスナップショットを一覧の 1 行に変換する。ゴールが無いか
    // 完了済み（complete）なら空配列を返し、一覧に出さない。
    const entry = ws.primary ? undefined : scenario.goalsByWorkspace?.[ws.id];
    const fixtureSnapshot = ws.primary
      ? scenario.goalSnapshot
      : entry?.snapshot;
    const fixtureSessionId = ws.primary ? scenario.sessionId : entry?.sessionId;
    const fixtureDisplayName = ws.primary
      ? scenario.displayName
      : (entry?.displayName ?? null);
    const project = (
      sessionId: string | undefined,
      displayName: string | null,
      snapshot: GoalSnapshotV2 | undefined,
    ) => {
      const goal = snapshot?.goal;
      return snapshot && goal && goal.status !== 'complete'
        ? [
            {
              sessionId,
              displayName,
              condition: goal.objective,
              iterations: goal.turnCount,
              setAt: goal.createdAt,
              hasActivePrompt: snapshot.activity !== 'idle',
              snapshot,
            },
          ]
        : [];
    };
    // Sessions allocated into this workspace by POST /session carry their
    // own goals, exactly like the real route enumerating live sessions.
    // （POST /session でこのワークスペースに割り当てられたセッションは自分のゴールを持つ。
    // 本物のルートが稼働中のセッションを列挙するのと同じ。）新しい順（setAt 降順）に並べる。
    const goals = [
      ...project(fixtureSessionId, fixtureDisplayName, fixtureSnapshot),
      ...scenario.allocatedSessions
        .filter((session) => session.workspaceCwd === ws.cwd)
        .flatMap((session) =>
          project(session.sessionId, session.displayName, session.snapshot),
        ),
    ].sort((a, b) => b.setAt - a.setAt);
    await json(route, { v: 1, goals, droppedCount: 0 });
    return;
  }
  // 【補足】旧来のプライマリ専用のゴール一覧。scenario.goalSnapshot だけから作る。
  if (method === 'GET' && path === '/goals') {
    const goal = scenario.goalSnapshot.goal;
    await json(route, {
      v: 1,
      goals:
        goal && goal.status !== 'complete'
          ? [
              {
                sessionId: scenario.sessionId,
                displayName: scenario.displayName,
                condition: goal.objective,
                iterations: goal.turnCount,
                setAt: goal.createdAt,
                hasActivePrompt: scenario.goalSnapshot.activity !== 'idle',
                snapshot: scenario.goalSnapshot,
              },
            ]
          : [],
      droppedCount: 0,
    });
    return;
  }

  const goalMatch = path.match(/^\/session\/([^/]+)\/goal\/?$/);
  if (goalMatch) {
    // Resolve the target snapshot by session id so controlling a secondary
    // goal does not mutate the primary's card (the real routes address the
    // owning runtime). The primary session always derives from
    // scenario.goalSnapshot — the map must not hold a second primary copy.
    //
    // 日本語
    // 対象のスナップショットをセッション ID で解決する。こうすると 2 つ目のワークスペースの
    // ゴールを操作しても、プライマリのカードは変わらない（本物のルートは所有している
    // ランタイムに宛てる）。プライマリのセッションは常に scenario.goalSnapshot から導出され、
    // マップがプライマリの 2 つ目の複製を持ってはならない。
    // 【補足】GET はそのまま返し、POST は reduceMockGoal() で制御要求（設定/一時停止など）を
    // 適用した結果を、元の持ち主（goalsByWorkspace / allocatedSessions / goalSnapshot）に書き戻す。
    const sessionId = decodeURIComponent(goalMatch[1]!);
    const wsEntry =
      sessionId === scenario.sessionId
        ? undefined
        : Object.values(scenario.goalsByWorkspace ?? {}).find(
            (entry) => entry.sessionId === sessionId,
          );
    const alloc = scenario.allocatedSessions.find(
      (session) => session.sessionId === sessionId,
    );
    const snapshot = wsEntry
      ? wsEntry.snapshot
      : alloc
        ? alloc.snapshot
        : scenario.goalSnapshot;
    if (method === 'GET') {
      await json(route, { snapshot });
      return;
    }
    const reduced = reduceMockGoal(snapshot, body as GoalControlRequest);
    if (wsEntry) {
      wsEntry.snapshot = reduced;
    } else if (alloc) {
      alloc.snapshot = reduced;
    } else {
      scenario.goalSnapshot = reduced;
    }
    await json(route, { snapshot: reduced });
    return;
  }
  const statusMatch = path.match(/^\/session\/([^/]+)\/status\/?$/);
  if (method === 'GET' && statusMatch) {
    // The real route answers with a flat `DaemonSessionSummary`; a `{v, state}`
    // envelope leaves every field the client reads (workspaceCwd, displayName,
    // worktree, branch) undefined, so session metadata restoration silently
    // does nothing in every scenario.
    //
    // 日本語
    // 本物のルートは平坦な `DaemonSessionSummary` を返す。`{v, state}` の包み（envelope）で
    // 返すと、クライアントが読むフィールド（workspaceCwd, displayName, worktree, branch）が
    // すべて undefined になり、どのシナリオでもセッションのメタデータ復元が黙って何もしなくなる。
    const statusSessionId = decodeURIComponent(statusMatch[1]!);
    const statusAlloc = scenario.allocatedSessions.find(
      (session) => session.sessionId === statusSessionId,
    );
    await json(route, {
      sessionId: statusAlloc ? statusAlloc.sessionId : scenario.sessionId,
      workspaceCwd: statusAlloc
        ? statusAlloc.workspaceCwd
        : scenario.workspaceCwd,
      displayName: statusAlloc ? statusAlloc.displayName : scenario.displayName,
    });
    return;
  }
  const statsMatch = path.match(/^\/session\/([^/]+)\/stats\/?$/);
  if (method === 'GET' && statsMatch) {
    // The composer reads session usage in the background. A mock session makes
    // no model API calls, so it reports zero usage and the reading renders
    // nothing; specs that exercise the reading override this route with their
    // own totals.
    //
    // 日本語
    // 入力欄（composer）はバックグラウンドでセッションの使用量を読む。モックのセッションは
    // モデル API を呼ばないので使用量 0 を返し、表示には何も出ない。この表示を検証する spec は、
    // 独自の集計値でこのルートを上書きする。
    await json(route, {
      v: 1,
      sessionId: decodeURIComponent(statsMatch[1] ?? ''),
      workspaceCwd: scenario.workspaceCwd,
      sessionStartTimeMs: Date.now() - 60_000,
      durationMs: 60_000,
      promptCount: 0,
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });
    return;
  }

  // 【補足】ミッドターンメッセージ（エージェントの応答生成中に追加で送るメッセージ）の
  // 一覧取得と取り消し（DELETE）。下の POST .../mid-turn-message が追加側。
  const midTurnMatch = path.match(
    /^\/session\/([^/]+)\/mid-turn-messages(?:\/([^/]+))?\/?$/,
  );
  if (midTurnMatch) {
    const messageId = midTurnMatch[2]
      ? decodeURIComponent(midTurnMatch[2])
      : undefined;
    if (method === 'DELETE' && messageId) {
      const before = scenario.midTurnMessages.length;
      scenario.midTurnMessages = scenario.midTurnMessages.filter(
        (message) => message.messageId !== messageId,
      );
      await json(route, {
        removed: scenario.midTurnMessages.length !== before,
      });
      return;
    }
    await json(route, {
      messages: scenario.midTurnMessages,
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    return;
  }
  if (
    method === 'POST' &&
    /^\/session\/[^/]+\/mid-turn-message\/?$/.test(path)
  ) {
    const text = readStringField(body, 'message');
    const messageId =
      readStringField(body, 'messageId') ??
      `mid-turn-${scenario.midTurnMessages.length + 1}`;
    if (!text) {
      await badRequest(route, 'Invalid mid-turn message.');
      return;
    }
    scenario.midTurnMessages.push({ messageId, text });
    await json(route, { accepted: true, messageId });
    return;
  }

  // 【補足】ここから先は `/session/:id/:action(/:extra)` 形式の汎用ルート。
  // action（load / resume / branch / artifacts / transcript / prompt / ...）で分岐する。
  const sessionMatch = path.match(
    /^\/session\/([^/]+)\/([^/]+)(?:\/([^/]+))?\/?$/,
  );
  if (sessionMatch) {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const action = sessionMatch[2];
    const extra = sessionMatch[3] ? decodeURIComponent(sessionMatch[3]) : '';
    if (action === 'load' || action === 'resume') {
      await json(route, restoredSessionEnvelope(scenario, sessionId));
      return;
    }
    if (action === 'branch') {
      if (!scenario.branch) {
        await json(route, { error: 'Branch scenario is not configured.' }, 404);
        return;
      }
      const branch = scenario.branch;
      const response: DaemonPersistedBranchedSession = {
        sessionId: branch.sessionId,
        displayName: branch.displayName,
        forkedFrom: {
          sessionId,
          displayName: scenario.displayName,
        },
      };
      await json(route, response, 201);
      return;
    }
    if (action === 'artifacts') {
      await json(route, sessionArtifactsEnvelope(scenario, sessionId));
      return;
    }
    if (action === 'transcript') {
      const cursor = searchParams.get('cursor');
      // The daemon refuses a cursor sent with a direction or an anchor: the
      // cursor already carries both. Answer the same way, so a client that
      // sends the pair fails here rather than only against a real daemon.
      //
      // 日本語
      // デーモンは、方向（direction）やアンカーと一緒に送られたカーソルを拒否する。カーソル
      // 自体がその両方の情報を含んでいるため。モックも同じように応答し、その組み合わせを送る
      // クライアントが本物のデーモン相手だけでなく、ここでも失敗するようにする。
      // 【補足】この後の処理: cursor が無ければ transcriptPage（最新ページ）、あれば
      // older[cursor] を返す。`{ status }` 項目は失敗応答を返し、`then` があれば
      // failedTranscriptReads で 2 回目以降は then のページを返す（再試行の検証用）。
      if (
        cursor &&
        (searchParams.has('direction') ||
          searchParams.has('beforeRecordId') ||
          searchParams.has('atRecordId'))
      ) {
        await json(
          route,
          {
            error: 'Invalid transcript cursor and anchor combination',
            code: 'invalid_transcript_cursor',
          },
          400,
        );
        return;
      }
      const configured = scenario.transcriptPage;
      let page: MockTranscriptPage | undefined = configured;
      if (cursor) {
        const entry = configured?.older?.[cursor];
        if (entry && 'status' in entry) {
          let failed = failedTranscriptReads.get(scenario);
          if (!failed) {
            failed = new Set();
            failedTranscriptReads.set(scenario, failed);
          }
          if (!entry.then || !failed.has(cursor)) {
            failed.add(cursor);
            await json(
              route,
              { error: 'Transcript page is unavailable' },
              entry.status,
            );
            return;
          }
          page = entry.then;
        } else {
          page = entry;
        }
      }
      await json(route, {
        v: 1,
        sessionId,
        events: page?.events ?? [],
        hasMore: page?.hasMore ?? false,
        ...(page?.nextCursor !== undefined
          ? { nextCursor: page.nextCursor }
          : {}),
      });
      return;
    }
    // 【補足】プロンプト送信。本物と同じく 202 Accepted で promptId を返すだけで、
    // 応答の中身（SSE イベント）はテスト側が controller.sendEvent() で流す。
    if (action === 'prompt') {
      if (!isPromptRequest(body)) {
        await badRequest(route, 'Invalid prompt request.');
        return;
      }
      await json(
        route,
        {
          promptId: promptIdFor(body),
          lastEventId: maxEventId(scenario.events),
        },
        202,
      );
      return;
    }
    if (action === 'pending-prompts') {
      if (method === 'DELETE') {
        await json(route, { removed: true });
        return;
      }
      await json(route, { pendingPrompts: [] });
      return;
    }
    if (action === 'permission') {
      await json(route, {});
      return;
    }
    if (action === 'context') {
      if (scenario.contextDelayMs) {
        await new Promise((resolve) =>
          setTimeout(resolve, scenario.contextDelayMs),
        );
      }
      await json(route, {
        v: 1,
        sessionId,
        workspaceCwd: scenario.workspaceCwd,
        state: scenario.state,
      });
      return;
    }
    if (action === 'supported-commands') {
      await json(route, {
        v: 1,
        sessionId,
        availableCommands: [],
        availableSkills: [],
        ...(scenario.supportedCommands ?? {}),
      });
      return;
    }
    if (action === 'tasks') {
      await json(route, {
        v: 1,
        sessionId,
        now: Date.now(),
        tasks: scenario.workflowTasks ?? [],
      });
      return;
    }
    if (action === 'saved-workflows') {
      const detail = scenario.savedWorkflowDetails?.[extra];
      await json(route, {
        v: 1,
        sessionId,
        name: extra,
        workflow: detail ? { v: 1, sessionId, name: extra, ...detail } : null,
      });
      return;
    }
    // 【補足】モデル切り替え。applyScenarioCurrentModel() でシナリオ内の関連箇所を
    // まとめて更新するので、後続の GET /workspace/providers なども新モデルを返す。
    if (action === 'model') {
      const modelId = readStringField(body, 'modelId');
      if (!modelId) {
        await badRequest(route, 'Invalid model request.');
        return;
      }
      applyScenarioCurrentModel(scenario, modelId);
      await json(route, { sessionId, modelId });
      return;
    }
    // 【補足】セッション設定項目の変更。対応するのは 2 種類だけ:
    // 1. workflow_mode: 値は on/off のみ、persist 指定は不可、項目の
    //    `_meta['qwen.workflowMode'].available` が true のときだけ on にできる。
    // 2. reasoning_effort（推論の深さ）: 項目の options に含まれる値か、`default`
    //    （_meta の defaultEffort に置き換える）のみ受け付ける。
    // それ以外は 400。成功時は state.configOptions の currentValue を書き換える。
    if (action === 'config-option') {
      const configId = readStringField(body, 'configId');
      const value = readStringField(body, 'value');
      const persist = getRecordValue(body, 'persist');
      if (configId === 'workflow_mode') {
        const currentConfigOptions = Array.isArray(scenario.state.configOptions)
          ? scenario.state.configOptions
          : [];
        const workflow = currentConfigOptions.find(
          (option) => isRecord(option) && option['id'] === configId,
        );
        const metadata = getRecordValue(
          getRecordValue(workflow, '_meta'),
          'qwen.workflowMode',
        );
        if (
          (value !== 'on' && value !== 'off') ||
          (isRecord(body) && 'persist' in body) ||
          !isRecord(metadata) ||
          typeof metadata['available'] !== 'boolean' ||
          (value === 'on' && !metadata['available'])
        ) {
          await badRequest(route, 'Unsupported workflow mode request.');
          return;
        }
        const configOptions = currentConfigOptions.map((option) =>
          isRecord(option) && option['id'] === configId
            ? {
                ...option,
                currentValue: value,
                _meta: {
                  ...(isRecord(option['_meta']) ? option['_meta'] : {}),
                  'qwen.workflowMode': {
                    ...metadata,
                    effective: value === 'on' && metadata['available'],
                  },
                },
              }
            : option,
        );
        scenario.state.configOptions = configOptions;
        await json(route, { configOptions, persisted: true });
        return;
      }
      if (
        configId !== 'reasoning_effort' ||
        !value ||
        (persist !== undefined && typeof persist !== 'boolean')
      ) {
        await badRequest(route, 'Invalid config-option request.');
        return;
      }
      const currentConfigOptions = Array.isArray(scenario.state.configOptions)
        ? scenario.state.configOptions
        : [];
      const reasoningOption = currentConfigOptions.find(
        (option) => isRecord(option) && option['id'] === configId,
      );
      const allowedValues = isRecord(reasoningOption)
        ? reasoningOption['options']
        : undefined;
      const reasoningMeta = isRecord(reasoningOption)
        ? getRecordValue(reasoningOption, '_meta')
        : undefined;
      const qwenReasoningMeta = isRecord(reasoningMeta)
        ? getRecordValue(reasoningMeta, 'qwenCode/reasoning')
        : undefined;
      const defaultEffort = isRecord(qwenReasoningMeta)
        ? readStringField(qwenReasoningMeta, 'defaultEffort')
        : undefined;
      const selectedValue =
        value === 'default' && defaultEffort ? defaultEffort : value;
      if (
        !Array.isArray(allowedValues) ||
        ((value !== 'default' || !defaultEffort) &&
          !allowedValues.some((option) => {
            return (
              isRecord(option) &&
              readStringField(option, 'value') === selectedValue
            );
          }))
      ) {
        await badRequest(route, 'Unsupported config-option value.');
        return;
      }
      const configOptions = currentConfigOptions.map((option) =>
        isRecord(option) && option['id'] === configId
          ? { ...option, currentValue: selectedValue }
          : option,
      );
      scenario.state.configOptions = configOptions;
      await json(route, { configOptions, persisted: persist === true });
      return;
    }
    // 【補足】承認モード（ツール実行をどこまで自動許可するか）の変更。
    // DAEMON_APPROVAL_MODES に含まれる値だけを受け付け、currentMode・state.modes・
    // providers.approvalMode の 3 か所を揃えて更新し、変更前の値も返す。
    if (action === 'approval-mode') {
      const mode = readStringField(body, 'mode');
      if (!mode || !isApprovalMode(mode)) {
        await badRequest(route, 'Invalid approval mode request.');
        return;
      }
      const previous = scenario.currentMode;
      scenario.currentMode = mode;
      scenario.state.modes = {
        ...(isRecord(scenario.state.modes) ? scenario.state.modes : {}),
        currentModeId: mode,
      };
      scenario.providers = {
        ...scenario.providers,
        approvalMode: mode,
      };
      await json(route, {
        sessionId,
        previous,
        mode,
        persisted: getRecordValue(body, 'persist') === true,
      });
      return;
    }
    if (action === 'heartbeat') {
      await json(route, { ok: true });
      return;
    }
    if (action === 'cancel') {
      await json(route, {});
      return;
    }
    if (action === 'detach') {
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    // 【補足】通常 `/events`（SSE）はブラウザ内で sseTransport の fetch 差し替えが先に
    // 横取りするのでここには来ない。来た場合の保険として、SSE のコメント行
    // （`:` で始まる行）だけを返して接続を閉じる【推測】。
    if (action === 'events' || extra) {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: ': web-shell mock daemon\n\n',
      });
      return;
    }
  }

  if (method === 'POST' && /^\/permission\/[^/]+\/?$/.test(path)) {
    const response = body as PermissionResponse | undefined;
    await json(route, response ?? {});
    return;
  }

  // 【補足】isDaemonRoute() は通ったが、上のどの分岐にも当たらなかった場合。
  // 404 とルート名を返すので、モックの対応漏れに気付きやすい。
  await json(
    route,
    { error: `Unhandled mock daemon route: ${method} ${path}` },
    404,
  );
}

// 【補足】以下は応答本文を組み立てる小さなヘルパー群。
// sessionEnvelope: プライマリセッションの作成/接続応答（POST /session）。
function sessionEnvelope(
  scenario: WebShellDaemonScenario,
  options: { attached: boolean },
): DaemonSession {
  return {
    sessionId: scenario.sessionId,
    workspaceCwd: scenario.workspaceCwd,
    attached: options.attached,
    clientId: scenario.clientId,
    createdAt: now,
    hasActivePrompt: false,
  };
}

function standaloneOutputDirectory(sessionId: string): string {
  return `/tmp/qwen-web-shell-standalone/${sessionId}`;
}

// 【補足】新規スタンドアロンセッションの一覧用要約。作業ディレクトリは
// standaloneOutputDirectory() の仮パス、表示名は「Standalone N」になる。
function standaloneSummary(
  scenario: WebShellDaemonScenario,
  sessionId: string,
): DaemonStandaloneSessionSummary {
  return {
    sessionId,
    workspaceCwd: standaloneOutputDirectory(sessionId),
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    createdAt: now,
    updatedAt: now,
    displayName: `Standalone ${scenario.standaloneSessions.length + 1}`,
    clientCount: 1,
    hasActivePrompt: false,
    isArchived: false,
  };
}

function standaloneSessionEnvelope(
  scenario: WebShellDaemonScenario,
  summary: DaemonStandaloneSessionSummary,
  attached: boolean,
): DaemonStandaloneSession {
  return {
    sessionId: summary.sessionId,
    workspaceCwd: summary.workspaceCwd,
    attached,
    clientId: scenario.clientId,
    createdAt: summary.createdAt ?? now,
    hasActivePrompt: false,
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    projectlessOutputDirectory: standaloneOutputDirectory(summary.sessionId),
    workingDirectory: { state: 'ready' },
  };
}

function restoredStandaloneSessionEnvelope(
  scenario: WebShellDaemonScenario,
  summary: DaemonStandaloneSessionSummary,
): DaemonRestoredStandaloneSession {
  return {
    ...standaloneSessionEnvelope(scenario, summary, true),
    state: { ...scenario.state, displayName: summary.displayName },
    compactedReplay: [],
    liveJournal: [],
    lastEventId: 0,
  };
}

// 【補足】POST /session/:id/load|resume の応答。過去イベントを compactedReplay として
// 返し、クライアントはこれを再生してトランスクリプトを復元する。分岐セッション
// （scenario.branch）の ID なら、その分岐用のイベントと表示名を使う。
function restoredSessionEnvelope(
  scenario: WebShellDaemonScenario,
  sessionId: string,
): DaemonRestoredSession {
  const branch =
    scenario.branch?.sessionId === sessionId ? scenario.branch : undefined;
  const events = branch?.events ?? scenario.events;
  return {
    sessionId,
    workspaceCwd: scenario.workspaceCwd,
    attached: true,
    clientId: branch?.clientId ?? scenario.clientId,
    createdAt: now,
    hasActivePrompt: false,
    state: branch
      ? { ...scenario.state, displayName: branch.displayName }
      : scenario.state,
    compactedReplay: events,
    liveJournal: [],
    lastEventId: maxEventId(events),
  };
}

// 【補足】イベント列の最大 ID（ID が無いイベントは無視）。lastEventId として返す。
function maxEventId(events: readonly DaemonEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.id ?? max), 0);
}

// 【補足】プロンプト要求の `_meta.promptId` があればそれを、無ければ固定の
// 'prompt-e2e' を promptId として使う。spec 側でも turnCompleteEvent() に同じ ID を
// 渡すために export されている（例: e2e/web-shell.session-scheduled-tasks.spec.ts）。
export function promptIdFor(body: PromptRequest): string {
  const meta = body?._meta;
  if (meta && typeof meta['promptId'] === 'string') return meta['promptId'];
  return 'prompt-e2e';
}

// 【補足】ゴール（エージェントに継続して追わせる目標）の制御要求を、スナップショットに
// 適用して新しいスナップショットを返す純粋関数（引数は書き換えない）。
// - clear: ゴールを消し、clearedGoal（墓標）を付ける。
// - create / replace: 新しいゴールを revision 1 で作る。
// - edit / pause / resume など: revision を 1 進め、目的文や状態を更新する。
//   active だった時間を activeTimeMs に積算する。
function reduceMockGoal(
  snapshot: GoalSnapshotV2,
  request: GoalControlRequest,
): GoalSnapshotV2 {
  const current = snapshot.goal;
  const timestamp = Date.now();
  if (request.action === 'clear') {
    // The daemon attaches the tombstone on clear, and it is what stops a stale
    // frame resurrecting the goal client-side — without it the e2e clear step
    // cannot exercise that path at all.
    //
    // 日本語
    // デーモンは clear 時に墓標（tombstone: 削除済みの印）を付ける。これがあるからこそ、
    // 古いフレームがクライアント側でゴールを復活させることを防げる。墓標が無いと、
    // E2E の clear 手順はその経路をまったく検証できない。
    return {
      v: 2,
      goal: null,
      activity: 'idle',
      ...(current
        ? {
            clearedGoal: {
              goalId: current.goalId,
              revision: current.revision + 1,
              updatedAt: timestamp,
            },
          }
        : {}),
    };
  }
  if (request.action === 'create' || request.action === 'replace') {
    return {
      v: 2,
      goal: {
        goalId: `goal-${timestamp}`,
        revision: 1,
        objective: request.objective.trim(),
        status: 'active',
        evidenceCursor: { recordId: null },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      activity: 'idle',
    };
  }
  if (!current) return snapshot;
  const activeTimeMs =
    current.activeTimeMs +
    (current.status === 'active'
      ? Math.max(0, timestamp - current.updatedAt)
      : 0);
  return {
    v: 2,
    goal: {
      ...current,
      revision: current.revision + 1,
      ...(request.action === 'edit'
        ? { objective: request.objective.trim() }
        : {}),
      ...(request.action === 'pause'
        ? { status: 'paused' as const }
        : request.action === 'resume'
          ? { status: 'active' as const }
          : {}),
      activeTimeMs,
      updatedAt: timestamp,
    },
    activity: 'idle',
  };
}

// 【補足】`body is PromptRequest` は型ガード（type guard）。true を返すと、呼び出し側の
// if ブロック内で body が PromptRequest 型として扱われる（Java の instanceof 後の
// キャストを関数に切り出したようなもの）。prompt 配列に有効なテキスト/画像ブロックが
// 1 つ以上あるかを確認する。
function isPromptRequest(body: unknown): body is PromptRequest {
  if (!isRecord(body)) return false;
  const prompt = body['prompt'];
  return Array.isArray(prompt) && prompt.some(isPromptContentBlock);
}

function isPromptContentBlock(block: unknown): boolean {
  if (!isRecord(block)) return false;
  if (block['type'] === 'text') {
    return readStringField(block, 'text') !== undefined;
  }
  if (block['type'] === 'image') {
    return (
      readStringField(block, 'data') !== undefined ||
      readStringField(block, 'url') !== undefined
    );
  }
  return false;
}

// 【補足】空白だけの文字列は「値なし」（undefined）として扱う点に注意。
function readStringField(body: unknown, key: string): string | undefined {
  const value = getRecordValue(body, key);
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function readStringArrayField(body: unknown, key: string): string[] {
  const value = getRecordValue(body, key);
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

// 【補足】チャネル設定の revision を進める。数値文字列なら +1、そうでなければ
// 末尾に `-next` を付ける。
function nextRevision(revision: string): string {
  const numeric = Number(revision);
  return Number.isSafeInteger(numeric) && numeric >= 0
    ? String(numeric + 1)
    : `${revision}-next`;
}

function isApprovalMode(mode: string): mode is DaemonApprovalMode {
  const modes: readonly string[] = DAEMON_APPROVAL_MODES;
  return modes.includes(mode);
}

function getRecordValue(body: unknown, key: string): unknown {
  if (!isRecord(body)) return undefined;
  return body[key];
}

function isRecord(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null;
}

function workspaceMcp(
  scenario: WebShellDaemonScenario,
): DaemonWorkspaceMcpStatus {
  return scenario.mcp;
}

function workspaceMcpTools(
  scenario: WebShellDaemonScenario,
  serverName: string,
): DaemonWorkspaceMcpToolsStatus {
  return {
    v: 1,
    workspaceCwd: scenario.workspaceCwd,
    serverName,
    initialized: true,
    acpChannelLive: true,
    tools: [],
    errors: [],
  };
}

function workspaceMcpResources(
  scenario: WebShellDaemonScenario,
  serverName: string,
): DaemonWorkspaceMcpResourcesStatus {
  return {
    v: 1,
    workspaceCwd: scenario.workspaceCwd,
    serverName,
    initialized: true,
    acpChannelLive: true,
    resources: [],
    errors: [],
  };
}

function workspaceTools(
  scenario: WebShellDaemonScenario,
): DaemonWorkspaceToolsStatus {
  return {
    v: 1,
    workspaceCwd: scenario.workspaceCwd,
    initialized: true,
    acpChannelLive: true,
    tools: [],
    errors: [],
  };
}

function workspaceVoice(
  scenario: WebShellDaemonScenario,
): DaemonWorkspaceVoiceStatus {
  return scenario.voice;
}

function sessionArtifactsEnvelope(
  scenario: WebShellDaemonScenario,
  sessionId: string,
): DaemonSessionArtifactsEnvelope {
  return {
    v: 1,
    sessionId,
    artifacts: scenario.artifacts,
    generatedAt: now,
    limits: { maxArtifacts: 100 },
  };
}

function workspaceFile(path: string, content: string): DaemonWorkspaceFile {
  const sizeBytes = new TextEncoder().encode(content).byteLength;
  return {
    kind: 'file',
    path,
    content,
    encoding: 'utf-8',
    bom: false,
    lineEnding: 'lf',
    sizeBytes,
    returnedBytes: sizeBytes,
    truncated: false,
    matchedIgnore: null,
    originalLineCount: null,
  };
}

// 【補足】JSON 応答を返す共通関数。CORS 許可ヘッダーとキャッシュ無効化ヘッダーを付ける。
async function json(route: Route, body: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: 'application/json',
    headers: {
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    },
    body: JSON.stringify(body),
  });
}

async function badRequest(route: Route, error: string): Promise<void> {
  await json(route, { error }, 400);
}

async function methodNotAllowed(
  route: Route,
  method: string,
  path: string,
): Promise<void> {
  await json(route, { error: `Method not allowed: ${method} ${path}` }, 405);
}
