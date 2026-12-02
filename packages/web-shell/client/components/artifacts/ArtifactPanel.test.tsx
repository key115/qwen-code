// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode, useEffect } from 'react';
import { Blob as NodeBlob } from 'node:buffer';
import { createRoot, type Root } from 'react-dom/client';
import { EditorView } from 'codemirror';
import type {
  DaemonSessionArtifact,
  DaemonSessionMonitorTaskStatus,
  DaemonSessionShellTaskStatus,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonScheduledTask,
  DaemonSessionActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { DaemonAvailability } from '../../daemon/availability.js';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { TOAST_REQUEST_EVENT, type ToastRequestDetail } from '../ToastHost';
import type { WebShellRightPanelItem } from '../../customization';
import type { ArtifactWorkspaceTarget } from './useArtifactWorkspaceTarget';
import type { TurnOutputScheduledTask } from './TurnOutputs';
import {
  scheduledTaskRuntimeKey,
  type SessionDurableScheduledTask,
} from '../../hooks/useSessionScheduledTasks';

// 【補足】このファイルの役割: packages/web-shell/client/components/artifacts/ArtifactPanel.tsx の単体テスト。
// ArtifactPanel は Web Shell の右側パネルで、成果物（artifact）・ファイル・レビュー差分・ターミナル・
// 監視/シェルタスク・スケジュール済みタスク・サイドタスク・変更概要などをタブで表示する。
// - 本番の呼び出し元: packages/web-shell/client/App.tsx が <ArtifactPanel> を docked/drawer の 2 箇所で描画する。
// - 実行環境は jsdom（1 行目の @vitest-environment 指定）。React の createRoot + act() で実際に描画し、
//   DOM を querySelector で検査する（Java の Selenium/HtmlUnit に近い発想だがブラウザは使わない）。
// - daemon 通信（@qwen-code/web-shell/daemon-react-sdk のフック群）はモックし、どのワークスペース向けの
//   操作が呼ばれたか（呼び出し先・引数）を検証する。
// - 「artifact workspace authority」では useArtifactWorkspaceTarget()（useArtifactWorkspaceTarget.ts →
//   artifact-workspace-target.ts）が、権限（capability）の撤回や所有者の消失時に操作を拒否する（fail closed）ことを確認する。
// 【補足】vi.hoisted(): vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行される。
// ファクトリから参照する値も先に存在している必要があるため、vi.hoisted() で同じく巻き上げて作る。
// mockDocxRender は docx-preview の renderAsync の代わりで、DOCX プレビュー描画の検証に使う。
const mockDocxRender = vi.hoisted(() => vi.fn());
vi.mock('docx-preview', () => ({ renderAsync: mockDocxRender }));

// 【補足】大きな PDF の範囲読み込みプレビュー（WorkspacePdfRangePreview）を「Open full PDF」ボタンだけの軽量モックにする。
// data-pdf-size でサイズの受け渡しを、onOpenFull でフル表示要求の配線を検証できる。
vi.mock('./WorkspacePdfRangePreview', () => ({
  default: function MockWorkspacePdfRangePreview({
    initialStat,
    onOpenFull,
  }: {
    initialStat: { sizeBytes: number };
    onOpenFull: () => void;
  }) {
    return (
      <button data-pdf-size={initialStat.sizeBytes} onClick={onOpenFull}>
        Open full PDF
      </button>
    );
  },
}));

// 【補足】URL.createObjectURL / revokeObjectURL は一部テストで差し替えるため、元のプロパティ記述子を保存して afterEach で復元する。
const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'createObjectURL',
);
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'revokeObjectURL',
);

// 【補足】daemon SDK のフックが返す操作群のモック。
// - mockActions: セッション単位の操作（タスクのキャンセル・一覧・実行状況の取得）。
// - mockWorkspaceActions: 主ワークスペース（primary）向けのレガシー経路の操作。
// - mockSecondaryWorkspaceActions: client.workspaceByCwd(cwd) が返す「ワークスペース修飾付き」の操作。
//   primary/secondary どちらの cwd でも同じオブジェクトを返すので、経路の判定はこのモックの呼び出しと
//   workspaceByCwd の引数で行う。
// - mockWorkspace.capabilities: daemon が広告する機能フラグ（features）とワークスペース一覧。
//   テストごとに書き換えて、権限の有無や所有者の追加・削除を再現する。
const {
  mockActions,
  mockWorkspace,
  mockWorkspaceActions,
  mockSecondaryWorkspaceActions,
} = vi.hoisted(() => {
  const mockSecondaryWorkspaceActions = {
    readWorkspaceFile: vi.fn(),
    readWorkspaceFileBytes: vi.fn(),
    fileStat: vi.fn(),
    dirList: vi.fn(),
    uploadWorkspaceFile: vi.fn(),
    deleteWorkspaceFile: vi.fn(),
    writeWorkspaceFile: vi.fn(),
    createWorkspaceDirectory: vi.fn(),
    deleteWorkspaceDirectory: vi.fn(),
  };
  return {
    mockActions: {
      cancelTask: vi.fn(),
      getTasks: vi.fn(),
      getTaskRuntime: vi.fn(),
    },
    mockWorkspaceActions: {
      readFileBytes: vi.fn(),
      readWorkspaceFile: vi.fn(),
      stat: vi.fn(),
      listDirectory: vi.fn(),
      listScheduledTasks: vi.fn(),
      updateScheduledTask: vi.fn(),
      deleteScheduledTask: vi.fn(),
    },
    mockSecondaryWorkspaceActions,
    mockWorkspace: {
      capabilities: {
        features: [] as string[],
        workspaceCwd: '/primary',
        workspaces: [
          {
            id: 'primary-id',
            cwd: '/primary',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary-id',
            cwd: '/secondary',
            primary: false,
            trusted: true,
          },
        ],
      },
      client: {
        workspaceByCwd: vi.fn(() => mockSecondaryWorkspaceActions),
        readSessionArtifactContent: vi.fn(),
      },
    },
  };
});

// 【補足】importOriginal() で本物のモジュールを読み込み、フックだけをモックに差し替える（部分モック）。
// useConnection は固定のセッション ID / クライアント ID を返す。
vi.mock(
  '@qwen-code/web-shell/daemon-react-sdk',
  async (importOriginal: () => Promise<Record<string, unknown>>) => ({
    ...(await importOriginal()),
    useActions: () => mockActions,
    useWorkspace: () => mockWorkspace,
    useConnection: () => ({
      sessionId: 'active-session',
      clientId: 'active-viewer',
    }),
    useWorkspaceActions: () => mockWorkspaceActions,
  }),
);

// 【補足】ファイルツリーの遅延 import 失敗時に「ホストページを再読み込みしてよいか」を決める設定のモック。
// standalone（単独起動か埋め込みか）、token（daemon トークン）、survives（再読み込み後もトークンが残るか）を
// テストから切り替える。
const reloadPolicy = vi.hoisted(() => ({
  standalone: true,
  token: undefined as string | undefined,
  survives: true,
}));
vi.mock('../../config/daemon-target', () => ({
  useDaemonTargetOptional: () =>
    reloadPolicy.standalone ? { activeToken: reloadPolicy.token } : undefined,
}));
vi.mock('../../config/daemon', async (original) => ({
  ...(await original<typeof import('../../config/daemon')>()),
  hasReloadSurvivableDaemonToken: () => reloadPolicy.survives,
}));

// 【補足】WorkspaceFileBrowser / PierreFilePreview モックの制御値と観測値。loadError はモジュール取得時の例外、
// sourceError はソース表示描画時の例外を起こし、loadAttempts は読み込み試行回数、current は最後に渡された props を記録する。
const fileBrowserProps = vi.hoisted(() => ({
  loadError: undefined as Error | undefined,
  sourceError: undefined as Error | undefined,
  loadAttempts: 0,
  previewPath: undefined as string | undefined,
  current: undefined as
    | { workspaceCwd: string; onReferenceFile?: (path: string) => void }
    | undefined,
}));

// 【補足】WorkspaceFileBrowser のモック。export を getter にすることで「遅延 import 時の読み込み失敗」を再現できる。
// マウント時に listDirectory('.') を呼び、ワークスペース操作がどの経路を通るかも検証可能にしている。
vi.mock('./WorkspaceFileBrowser', () => {
  const WorkspaceFileBrowser = (props: {
    workspaceCwd: string;
    onReferenceFile?: (path: string) => void;
    actions: ArtifactWorkspaceTarget['actions'];
    renderPreview: (
      path: string,
      source: boolean,
      version: number,
    ) => React.ReactNode;
  }) => {
    fileBrowserProps.current = props;
    useEffect(() => {
      void props.actions.listDirectory('.').catch(() => {});
    }, [props.actions]);
    return (
      <div data-testid="workspace-file-browser" data-cwd={props.workspaceCwd}>
        {fileBrowserProps.previewPath &&
          props.renderPreview(fileBrowserProps.previewPath, true, 0)}
      </div>
    );
  };
  return {
    get WorkspaceFileBrowser() {
      fileBrowserProps.loadAttempts++;
      if (fileBrowserProps.loadError) throw fileBrowserProps.loadError;
      return WorkspaceFileBrowser;
    },
  };
});

// 【補足】ファイルのソース表示（PierreFilePreview）のモック。sourceError があれば effect 内で throw し、エラー境界（Error Boundary）での回復表示を検証する。
vi.mock('./PierreFilePreview', () => ({
  default: function MockFileSource() {
    useEffect(() => {
      if (fileBrowserProps.sourceError) throw fileBrowserProps.sourceError;
    }, []);
    return <div data-testid="recovered-file-source" />;
  },
}));

// 【補足】xterm ベースの TerminalPanel は jsdom では動かないため、terminalId を属性に持つだけの div に置き換える。
vi.mock('../terminal/TerminalPanel', () => ({
  TerminalPanel: ({ terminalId }: { terminalId: string }) => (
    <div data-testid="terminal-panel" data-terminal-id={terminalId} />
  ),
}));

// 【補足】SideTaskPanel に渡された props を記録し、ArtifactPanel からの配線（モデル管理ポリシー等）を検証する。
const sideTaskPanelProps = vi.hoisted(() => ({
  current: undefined as Record<string, unknown> | undefined,
}));
vi.mock('./SideTaskPanel', () => ({
  SideTaskPanel: (props: Record<string, unknown>) => {
    sideTaskPanelProps.current = props;
    return <div data-testid="side-task-panel" />;
  },
}));

// 【補足】useChangeOverview フックの引数を記録して固定の空結果を返す。変更概要（change overview）タブの配線検証用。
const changeOverviewHook = vi.hoisted(() => ({
  args: undefined as unknown[] | undefined,
}));
vi.mock('./useChangeOverview', () => ({
  useChangeOverview: (...args: unknown[]) => {
    changeOverviewHook.args = args;
    return {
      gitAvailable: true,
      loadFailed: false,
      loading: false,
      units: [],
      commitsTruncated: false,
      refresh: vi.fn(),
    };
  },
}));

// 【補足】モック定義の後でテスト対象を動的 import する（ESM のトップレベル await）。ArtifactPanelTab は
// ArtifactPanel の props 型からタブ要素の型を取り出したもの（Parameters<typeof F>[0] は Java に無い型レベルの演算）。
const { ArtifactPanel } = await import('./ArtifactPanel');
type ArtifactPanelTab = Parameters<typeof ArtifactPanel>[0]['tabs'][number];
const { useArtifactWorkspaceTarget } = await import(
  './useArtifactWorkspaceTarget'
);

// 【補足】React に「act() 環境である」ことを伝えるグローバルフラグ。無いと act() 使用時に警告が出る。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】mounted は afterEach で全ルートをアンマウントするための記録。latestArtifactWorkspaceTarget はプローブが最後に得たフックの戻り値。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
let latestArtifactWorkspaceTarget: ArtifactWorkspaceTarget | undefined;

// 【補足】useArtifactWorkspaceTarget() を直接呼ぶ最小コンポーネント（プローブ）。revision を変えて再描画させ、
// capabilities 変更後にフックが返す target/actions がどう変わるかを観測する。
function ArtifactWorkspaceTargetProbe({
  revision,
  workspaceCwd = '/secondary',
}: {
  revision: number;
  workspaceCwd?: string;
}) {
  latestArtifactWorkspaceTarget = useArtifactWorkspaceTarget(workspaceCwd);
  return <span data-revision={revision} />;
}

// 【補足】以下は各タブ種別の ArtifactPanel を組み立てるヘルパー。monitorPanel/shellPanel は監視タスク・シェルタスク 1 件のタブを表示する。
function monitorPanel(
  task: DaemonSessionMonitorTaskStatus,
  sessionActions?: DaemonSessionActions,
) {
  return (
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            id: 'monitor:monitor-1',
            kind: 'monitor',
            title: task.description,
            task,
            sessionActions,
          },
        ]}
        activeTabId="monitor:monitor-1"
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onOpenFilePreview={() => {}}
        onClose={() => {}}
      />
    </I18nProvider>
  );
}

function shellPanel(task: DaemonSessionShellTaskStatus) {
  return (
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            id: 'shell:shell-1',
            kind: 'shell',
            title: task.command,
            task,
          },
        ]}
        activeTabId="shell:shell-1"
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onOpenFilePreview={() => {}}
        onClose={() => {}}
      />
    </I18nProvider>
  );
}

// 【補足】code_review メタデータを持つワークスペース保存の成果物を作る。patch で一部を上書きできる（Partial<T> は全プロパティを省略可能にした型）。
function codeReviewArtifact(
  patch: Partial<DaemonSessionArtifact> = {},
): DaemonSessionArtifact {
  return {
    id: 'review-artifact',
    kind: 'other',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    title: 'Code review result',
    workspacePath: '.qwen/reviews/review.json',
    metadata: { artifactType: 'code_review', schemaVersion: 1 },
    retention: 'ephemeral',
    clientRetained: false,
    createdAt: '2026-08-03T00:00:00.000Z',
    updatedAt: '2026-08-03T00:00:00.000Z',
    ...patch,
  };
}

// 【補足】コードレビュー専用レンダラーが受理する、スキーマ準拠の最小のレビュー文書（JSON 文字列）。
const validCodeReviewDocument = JSON.stringify({
  schemaVersion: 1,
  target: 'local',
  effort: 'high',
  verdict: {
    event: 'APPROVE',
    verdictLine: 'Verdict: Approve',
    baseEvent: 'APPROVE',
    cappedBy: [],
    downgraded: false,
    downgradedFrom: null,
  },
  findings: [],
  counts: {
    total: 0,
    bySeverity: {
      Critical: 0,
      Suggestion: 0,
      'Nice to have': 0,
    },
    byConfidence: { high: 0, low: 0 },
    held: 0,
  },
  outcomesRecorded: false,
  markdownReportPath: '.qwen/reviews/review.md',
});

// 【補足】外部 URL を指すリンク成果物。ワークスペース所有者を必要としないケースの検証に使う。
function linkArtifact(): DaemonSessionArtifact {
  return {
    id: 'review-artifact',
    kind: 'link',
    storage: 'external_url',
    source: 'tool',
    status: 'available',
    title: 'Issue 9059',
    url: 'https://github.com/QwenLM/qwen-code/issues/9059',
    retention: 'ephemeral',
    clientRetained: false,
    createdAt: '2026-08-13T06:13:59.048Z',
    updatedAt: '2026-08-13T06:13:59.048Z',
  };
}

// 【補足】成果物 1 件をタブとして開いた ArtifactPanel を返す。owner に null を渡すと所有ワークスペース情報なしのタブになる
// （所有者不明のときに fail closed するかの検証用）。
function artifactPanel(
  artifact: DaemonSessionArtifact,
  owner: {
    workspaceCwd: string;
    workspaceId: string;
    sourceSessionId?: string;
  } | null = {
    workspaceCwd: '/primary',
    workspaceId: 'primary-id',
  },
  language: 'en' | 'zh-CN' = 'en',
) {
  return (
    <I18nProvider language={language}>
      <ArtifactPanel
        artifacts={[artifact]}
        tabs={[
          {
            id: 'artifact:review-artifact',
            kind: 'artifact',
            title: artifact.title,
            artifactId: artifact.id,
            ...(owner ?? {}),
          },
        ]}
        activeTabId="artifact:review-artifact"
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onOpenFilePreview={() => {}}
        onClose={() => {}}
      />
    </I18nProvider>
  );
}

// 【補足】secondary ワークスペースに属する永続（durable）スケジュール済みタスクのサンプル。
const secondaryScheduledTask: DaemonScheduledTask = {
  id: 'cron-secondary',
  name: 'Secondary task',
  cron: '0 9 * * *',
  prompt: 'secondary only',
  recurring: true,
  enabled: true,
  createdAt: 1_700_000_000_000,
  lastFiredAt: null,
  nextRunAt: null,
  sessionId: 'active-session',
  runs: [],
};

// 【補足】スケジュール済みタスクの詳細タブを表示する ArtifactPanel を返す。options でライブスナップショット
// （durable / セッション単位）や停止・削除のコールバックを差し替える。workspaceId は Object.hasOwn で
// 「明示的に undefined を渡した」場合と「省略した」場合を区別している。
function scheduledTaskPanel(
  options: {
    workspaceCwd?: string;
    workspaceId?: string;
    task?: Partial<TurnOutputScheduledTask>;
    liveDurableScheduledTasks?: readonly SessionDurableScheduledTask[];
    confirmedDeletedDurableTaskKeys?: ReadonlySet<string>;
    hasLiveDurableScheduledSnapshot?: boolean;
    liveSessionScheduledTasks?: Parameters<
      typeof ArtifactPanel
    >[0]['liveSessionScheduledTasks'];
    liveSessionScheduledTasksOwnerSessionId?: string;
    hasLiveSessionScheduledSnapshot?: boolean;
    onCancelSessionScheduledTask?: Parameters<
      typeof ArtifactPanel
    >[0]['onCancelSessionScheduledTask'];
    onSessionScheduledTaskStopped?: Parameters<
      typeof ArtifactPanel
    >[0]['onSessionScheduledTaskStopped'];
    onDurableScheduledTaskDeleted?: Parameters<
      typeof ArtifactPanel
    >[0]['onDurableScheduledTaskDeleted'];
    sourceSessionId?: string;
  } = {},
) {
  const workspaceCwd = options.workspaceCwd ?? '/secondary';
  const workspaceId = Object.hasOwn(options, 'workspaceId')
    ? options.workspaceId
    : 'secondary-id';
  const taskPatch = options.task ?? {};
  const task: TurnOutputScheduledTask = {
    id: 'cron-secondary',
    toolCallId: 'cron-call',
    title: 'Secondary task',
    cron: '0 9 * * *',
    prompt: 'secondary only',
    recurring: true,
    durable: true,
    workspaceId,
    ...taskPatch,
  };
  return (
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            id: 'scheduled-task:secondary:cron-call',
            kind: 'scheduled_task',
            title: 'Scheduled Tasks',
            workspaceCwd,
            workspaceId,
            task,
            sourceSessionId: options.sourceSessionId ?? 'active-session',
          },
        ]}
        activeTabId="scheduled-task:secondary:cron-call"
        reviewChanges={[]}
        selectedReviewPath={null}
        liveDurableScheduledTasks={options.liveDurableScheduledTasks}
        confirmedDeletedDurableTaskKeys={
          options.confirmedDeletedDurableTaskKeys
        }
        liveSessionScheduledTasks={options.liveSessionScheduledTasks}
        liveSessionScheduledTasksOwnerSessionId={
          options.liveSessionScheduledTasksOwnerSessionId
        }
        hasLiveDurableScheduledSnapshot={
          options.hasLiveDurableScheduledSnapshot
        }
        hasLiveSessionScheduledSnapshot={
          options.hasLiveSessionScheduledSnapshot
        }
        onCancelSessionScheduledTask={options.onCancelSessionScheduledTask}
        onSessionScheduledTaskStopped={options.onSessionScheduledTaskStopped}
        onDurableScheduledTaskDeleted={options.onDurableScheduledTaskDeleted}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onOpenFilePreview={() => {}}
        onClose={() => {}}
      />
    </I18nProvider>
  );
}

// 【補足】各テスト後に共有モックとグローバル状態（URL の差し替え、__TAURI__、capabilities など）を初期値に戻し、テスト間の干渉を防ぐ。
afterEach(() => {
  reloadPolicy.standalone = true;
  reloadPolicy.token = undefined;
  reloadPolicy.survives = true;
  fileBrowserProps.loadError = undefined;
  fileBrowserProps.sourceError = undefined;
  fileBrowserProps.previewPath = undefined;
  fileBrowserProps.loadAttempts = 0;
  vi.unstubAllGlobals();
  sideTaskPanelProps.current = undefined;
  // The boundary matrix spies on DOMParser.prototype per row; restore it so
  // the leak cannot skew call-count assertions in later tests.
  //
  // 日本語
  // 境界値マトリクスのテストは行ごとに DOMParser.prototype をスパイするので、ここで元に戻し、
  // 漏れ出たスパイが後続テストの呼び出し回数の検証を狂わせないようにする。
  vi.restoreAllMocks();
  delete (window as { __TAURI__?: unknown }).__TAURI__;
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'createObjectURL');
  }
  if (originalRevokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'revokeObjectURL');
  }
  mockActions.cancelTask.mockReset();
  mockActions.getTasks.mockReset();
  mockActions.getTaskRuntime.mockReset();
  // The shell detail effect fetches once on mount. Keep it pending so the
  // synchronous assertions never race a post-render state update.
  //
  // 日本語
  // シェル詳細の effect はマウント時に 1 回取得を行う。それを未解決（pending）のままにして、
  // 同期的な検証が描画後の state 更新と競合しないようにする。
  mockActions.getTaskRuntime.mockImplementation(() => new Promise(() => {}));
  mockWorkspaceActions.readFileBytes.mockReset();
  mockWorkspaceActions.readWorkspaceFile.mockReset();
  mockWorkspaceActions.stat.mockReset();
  mockWorkspaceActions.listDirectory.mockReset();
  mockWorkspaceActions.listScheduledTasks.mockReset();
  mockWorkspaceActions.updateScheduledTask.mockReset();
  mockWorkspaceActions.deleteScheduledTask.mockReset();
  mockSecondaryWorkspaceActions.readWorkspaceFile.mockReset();
  mockSecondaryWorkspaceActions.readWorkspaceFileBytes.mockReset();
  mockSecondaryWorkspaceActions.fileStat.mockReset();
  mockSecondaryWorkspaceActions.dirList.mockReset();
  mockSecondaryWorkspaceActions.uploadWorkspaceFile.mockReset();
  mockSecondaryWorkspaceActions.deleteWorkspaceFile.mockReset();
  mockSecondaryWorkspaceActions.writeWorkspaceFile.mockReset();
  mockSecondaryWorkspaceActions.createWorkspaceDirectory.mockReset();
  mockSecondaryWorkspaceActions.deleteWorkspaceDirectory.mockReset();
  mockWorkspace.client.workspaceByCwd.mockClear();
  mockWorkspace.capabilities.features = [];
  latestArtifactWorkspaceTarget = undefined;
  mockWorkspace.capabilities = {
    workspaceCwd: '/primary',
    workspaces: [
      {
        id: 'primary-id',
        cwd: '/primary',
        primary: true,
        trusted: true,
      },
      {
        id: 'secondary-id',
        cwd: '/secondary',
        primary: false,
        trusted: true,
      },
    ],
  };
});

// 【補足】コンテキスト使用量 / トークン使用量タブの検証。アクティブなタブのパネルだけが、そのタブ自身の
// sessionActions でデータを読み込む（非表示タブは読み込まない）ことを確認する。
describe('ArtifactPanel context usage tabs', () => {
  it('loads only the selected usage panel with its own actions', async () => {
    const getContextUsage = vi.fn().mockResolvedValue({});
    const getStats = vi.fn().mockResolvedValue({});
    const contextActions = {
      getContextUsage,
    } as unknown as DaemonSessionActions;
    const tokenActions = { getStats } as unknown as DaemonSessionActions;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderPanel = (activeTabId: string) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[
            {
              id: 'context',
              kind: 'context_usage',
              title: 'Context Usage',
              sessionId: 'secondary',
              sessionActions: contextActions,
            },
            {
              id: 'token',
              kind: 'token_usage',
              title: 'Token Usage',
              sessionId: 'primary',
              sessionActions: tokenActions,
            },
          ]}
          activeTabId={activeTabId}
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    await act(async () => root.render(renderPanel('token')));
    expect(getStats).toHaveBeenCalledOnce();
    expect(getContextUsage).not.toHaveBeenCalled();
    await act(async () => root.render(renderPanel('context')));
    expect(getContextUsage).toHaveBeenCalledWith({
      detail: true,
      silent: true,
    });
    expect(getStats).toHaveBeenCalledOnce();
    expect(
      container.querySelector('button[title="Token Usage"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[title="Context Usage"]'),
    ).not.toBeNull();
  });
});

// 【補足】セッションの成果物一覧タブ（kind: 'artifacts'）の検証。
describe('ArtifactPanel artifacts list tab', () => {
  function renderPanel(props: {
    artifacts: readonly DaemonSessionArtifact[];
    sessionArtifacts?: readonly DaemonSessionArtifact[];
    onOpenArtifact?: (artifactId: string) => void;
    loading?: boolean;
  }) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={props.artifacts}
            sessionArtifacts={props.sessionArtifacts}
            onOpenArtifact={props.onOpenArtifact}
            loading={props.loading}
            tabs={[
              {
                id: 'artifacts:s1',
                kind: 'artifacts',
                title: 'Artifacts',
                sessionId: 's1',
              },
            ]}
            activeTabId="artifacts:s1"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    return container;
  }

  const artifact = {
    id: 'a1',
    kind: 'document',
    title: 'Quarterly report',
    workspacePath: 'reports/report.md',
  } as unknown as DaemonSessionArtifact;

  // 【補足】一覧が描画され、行のクリックで onOpenArtifact に成果物 ID が渡ること。
  it('renders the session artifact list and opens a clicked artifact', () => {
    const onOpenArtifact = vi.fn();
    const container = renderPanel({ artifacts: [artifact], onOpenArtifact });

    const list = container.querySelector('[data-testid="artifacts-list"]');
    expect(list).not.toBeNull();
    expect(container.textContent).toContain('report.md');
    const row = list!.querySelector<HTMLButtonElement>('button');
    act(() => row?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('a1');
  });

  // 【補足】成果物 0 件なら空状態を表示すること。
  it('shows the empty state when the session has no artifacts', () => {
    const container = renderPanel({ artifacts: [] });
    expect(
      container.querySelector('[data-testid="artifacts-list-empty"]'),
    ).not.toBeNull();
  });

  // 【補足】loading 中はスケルトン表示になること。
  it('shows a skeleton while artifacts load', () => {
    const container = renderPanel({ artifacts: [artifact], loading: true });
    expect(
      container.querySelector('[data-testid="artifacts-list-skeleton"]'),
    ).not.toBeNull();
  });

  // 【補足】タブバー上の成果物タブに lucide の package アイコンが出ること。
  it('shows the package icon on the artifacts tab in the tab bar', () => {
    const container = renderPanel({ artifacts: [artifact] });
    const tab = container.querySelector('[role="tab"][title="Artifacts"]');
    expect(tab).not.toBeNull();
    expect(tab!.querySelector('.lucide-package')).not.toBeNull();
  });

  // 【補足】sessionArtifacts があれば一覧はそれだけを表示し（ヘッダーの件数と一致）、ペイン側だけにある追加分は出さないこと。
  it('lists only the session artifacts, matching the header count, not pane extras', () => {
    const paneExtra = {
      ...artifact,
      id: 'pane-extra',
      workspacePath: 'pane.html',
    };
    const container = renderPanel({
      artifacts: [artifact, paneExtra],
      sessionArtifacts: [artifact],
    });
    expect(
      container.querySelectorAll('[data-testid="artifacts-list"] li'),
    ).toHaveLength(1);
    expect(container.textContent).toContain('report.md');
    expect(container.textContent).not.toContain('pane.html');
  });
});

// 【補足】ターミナルタブの検証。タブ切り替えでターミナルがアンマウントされない（接続や表示内容を失わない）ことと、
// 復元中（restoring）でもアクティブなターミナルを表示することを確認する。
describe('ArtifactPanel terminal tabs', () => {
  const renderPanel = (activeTabId: string, restoring = false) => (
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          { id: 'terminal-one', kind: 'terminal', title: 'Terminal' },
          { id: 'terminal-two', kind: 'terminal', title: 'Terminal (2)' },
        ]}
        activeTabId={activeTabId}
        restoring={restoring}
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onOpenFilePreview={() => {}}
        onClose={() => {}}
      />
    </I18nProvider>
  );

  // 【補足】切り替え前後で同じ DOM 要素が残る（toBe で同一性を比較）ことで、再マウントされていないことを確かめる。
  it('keeps terminal instances mounted while switching tabs', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(renderPanel('terminal-one')));
    const first = container.querySelector('[data-terminal-id="terminal-one"]');
    expect(
      container.querySelectorAll('[data-testid="terminal-panel"]'),
    ).toHaveLength(2);

    act(() => root.render(renderPanel('terminal-two')));

    expect(container.querySelector('[data-terminal-id="terminal-one"]')).toBe(
      first,
    );
    expect(
      container.querySelectorAll('[data-testid="terminal-panel"]'),
    ).toHaveLength(2);
  });

  // 【補足】restoring=true でも読み込みスケルトンに置き換わらないこと。
  it('keeps an active terminal visible while restoring', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(renderPanel('terminal-one', true)));

    expect(
      container.querySelector('[data-terminal-id="terminal-one"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="right-panel-loading-skeleton"]'),
    ).toBeNull();
  });
});

// 【補足】Web プレビュー（iframe）タブの検証。
describe('ArtifactPanel web previews', () => {
  // 【補足】タブやビューポート（desktop/mobile）を切り替えても iframe が再生成されず（ページ状態を保つ）、
  // 非表示時は hidden の祖先で隠され、mobile では幅 390px になること。
  it('keeps the application frame mounted across tab and viewport changes', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderPanel = (
      activeTabId: string,
      viewport: 'desktop' | 'mobile' = 'desktop',
    ) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[
            {
              id: 'preview',
              kind: 'web_preview',
              title: 'Web preview',
              url: 'http://localhost:6543',
              viewport,
            },
            { id: 'terminal', kind: 'terminal', title: 'Terminal' },
          ]}
          activeTabId={activeTabId}
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    act(() => root.render(renderPanel('preview')));
    const frame = container.querySelector('iframe');
    expect(frame).not.toBeNull();
    act(() => root.render(renderPanel('terminal')));
    expect(container.querySelector('iframe')).toBe(frame);
    expect(frame?.closest('[hidden]')).not.toBeNull();
    act(() => root.render(renderPanel('preview', 'mobile')));
    expect(container.querySelector('iframe')).toBe(frame);
    expect(frame?.closest('[hidden]')).toBeNull();
    expect(frame?.style.width).toBe('390px');
  });
});

// 【補足】useArtifactWorkspaceTarget()（artifact-workspace-target.ts）によるワークスペース権限制御の検証。
// - 操作は daemon が広告した所有者（workspaceByCwd(cwd)）経由でのみ行い、必要な機能フラグ
//   （例: workspace_file_delete と workspace_qualified_rest_core の両方）が無ければ操作自体を公開しない（undefined）。
// - SSH ワークスペースでは書き込み系の操作を公開しない。
// - 機能フラグの撤回や所有者の削除・置き換えが起きたら、取得済みの操作関数も実行中の Promise も
//   「no longer available」で拒否する（古い所有者の結果を画面に出さない＝別ワークスペースへの情報漏えい防止）。
describe('artifact workspace authority', () => {
  // 【補足】primary/secondary どちらでも、削除は workspaceByCwd(cwd) で得た修飾付き操作を通ること。
  it.each(['/primary', '/secondary'])(
    'deletes through the qualified advertised owner for %s',
    async (cwd) => {
      mockWorkspace.capabilities.features = [
        'workspace_file_delete',
        'workspace_qualified_rest_core',
      ];
      mockSecondaryWorkspaceActions.deleteWorkspaceFile.mockResolvedValue(
        undefined,
      );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() =>
        root.render(
          <ArtifactWorkspaceTargetProbe revision={0} workspaceCwd={cwd} />,
        ),
      );
      await latestArtifactWorkspaceTarget!.actions.deleteWorkspaceFile!(
        'nested/file.txt',
      );
      expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(cwd);
      expect(
        mockSecondaryWorkspaceActions.deleteWorkspaceFile,
      ).toHaveBeenCalledWith('nested/file.txt');
    },
  );

  // 【補足】機能フラグが片方欠ける、または SSH ワークスペースなら deleteWorkspaceFile を公開しないこと。
  it.each(['missing-delete', 'missing-rest', 'ssh'])(
    'does not expose unsupported deletion: %s',
    (reason) => {
      mockWorkspace.capabilities.features =
        reason === 'missing-delete'
          ? ['workspace_qualified_rest_core']
          : reason === 'missing-rest'
            ? ['workspace_file_delete']
            : ['workspace_file_delete', 'workspace_qualified_rest_core'];
      if (reason === 'ssh')
        mockWorkspace.capabilities = {
          ...mockWorkspace.capabilities,
          workspaces: mockWorkspace.capabilities.workspaces.map((entry) =>
            entry.cwd === '/secondary'
              ? { ...entry, ssh: { host: 'remote', directory: '/remote' } }
              : entry,
          ),
        };
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
      expect(
        latestArtifactWorkspaceTarget!.actions.deleteWorkspaceFile,
      ).toBeUndefined();
    },
  );

  // 【補足】削除要求中に機能フラグの撤回 / 所有者の削除が起きると、実行中の要求も取得済み関数での再要求も拒否され、
  // 実際の削除呼び出しは 1 回だけであること。
  it.each(['capability', 'owner'])(
    'rejects captured and pending deletion after %s revocation',
    async (reason) => {
      mockWorkspace.capabilities.features = [
        'workspace_file_delete',
        'workspace_qualified_rest_core',
      ];
      let finish!: () => void;
      mockSecondaryWorkspaceActions.deleteWorkspaceFile.mockReturnValue(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
      const remove =
        latestArtifactWorkspaceTarget!.actions.deleteWorkspaceFile!;
      const pending = remove('file.txt');
      mockWorkspace.capabilities = {
        ...mockWorkspace.capabilities,
        ...(reason === 'capability'
          ? { features: [] }
          : {
              workspaces: mockWorkspace.capabilities.workspaces.filter(
                (entry) => entry.cwd !== '/secondary',
              ),
            }),
      };
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={1} />));
      finish();
      await expect(pending).rejects.toThrow(/no longer available/);
      await expect(remove('file.txt')).rejects.toThrow(/no longer available/);
      expect(
        mockSecondaryWorkspaceActions.deleteWorkspaceFile,
      ).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】アップロードも修飾付き所有者経由で行い、結果をそのまま返すこと。
  it.each(['/primary', '/secondary'])(
    'uploads only through the qualified advertised owner for %s',
    async (cwd) => {
      mockWorkspace.capabilities.features = [
        'workspace_file_upload',
        'workspace_qualified_rest_core',
      ];
      const result = {
        kind: 'file_upload',
        path: 'src/file.bin',
        sizeBytes: 1,
        hash: 'sha256:test',
      };
      mockSecondaryWorkspaceActions.uploadWorkspaceFile.mockResolvedValue(
        result,
      );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() =>
        root.render(
          <ArtifactWorkspaceTargetProbe revision={0} workspaceCwd={cwd} />,
        ),
      );
      const request = { path: 'src/file.bin', data: new Blob(['x']) };
      await expect(
        latestArtifactWorkspaceTarget!.actions.uploadWorkspaceFile!(request),
      ).resolves.toEqual(result);
      expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(cwd);
      expect(
        mockSecondaryWorkspaceActions.uploadWorkspaceFile,
      ).toHaveBeenCalledWith(request, undefined);
    },
  );

  // 【補足】2 つの機能フラグが揃わなければ uploadWorkspaceFile を公開しないこと（%j は配列を JSON 表記でテスト名に埋め込む）。
  it.each([[], ['workspace_file_upload'], ['workspace_qualified_rest_core']])(
    'does not expose uploads without both capabilities: %j',
    (features) => {
      mockWorkspace.capabilities.features = features;
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
      expect(
        latestArtifactWorkspaceTarget!.actions.uploadWorkspaceFile,
      ).toBeUndefined();
    },
  );

  // 【補足】ワークスペース ID の無い旧形式の capabilities では、フラグが揃ってもアップロードを公開せず workspaceByCwd も呼ばないこと。
  it('does not expose uploads for an id-less legacy workspace even with both capabilities', () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/primary',
      features: ['workspace_file_upload', 'workspace_qualified_rest_core'],
    } as unknown as typeof mockWorkspace.capabilities;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <ArtifactWorkspaceTargetProbe revision={0} workspaceCwd="/primary" />,
      ),
    );
    expect(
      latestArtifactWorkspaceTarget!.actions.uploadWorkspaceFile,
    ).toBeUndefined();
    expect(mockWorkspace.client.workspaceByCwd).not.toHaveBeenCalled();
  });

  // 【補足】アップロード中の権限撤回で、実行中・取得済みの両方が拒否されること。
  it.each(['capability', 'owner'])(
    'rejects captured and pending uploads after %s revocation',
    async (revocation) => {
      mockWorkspace.capabilities.features = [
        'workspace_file_upload',
        'workspace_qualified_rest_core',
      ];
      let finish!: (value: unknown) => void;
      mockSecondaryWorkspaceActions.uploadWorkspaceFile.mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
      const upload =
        latestArtifactWorkspaceTarget!.actions.uploadWorkspaceFile!;
      const request = { path: 'file.bin', data: new Blob(['x']) };
      const pending = upload(request);
      if (revocation === 'capability') mockWorkspace.capabilities.features = [];
      else
        mockWorkspace.capabilities = {
          ...mockWorkspace.capabilities,
          workspaces: mockWorkspace.capabilities.workspaces.filter(
            (entry) => entry.cwd !== '/secondary',
          ),
        };
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={1} />));
      finish({
        kind: 'file_upload',
        path: 'file.bin',
        sizeBytes: 1,
        hash: 'sha256:test',
      });
      await expect(pending).rejects.toThrow(/no longer available/);
      await expect(upload(request)).rejects.toThrow(/no longer available/);
      expect(
        mockSecondaryWorkspaceActions.uploadWorkspaceFile,
      ).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】フォルダ削除が修飾付き所有者経由で行われること。
  it.each(['/primary', '/secondary'])(
    'deletes a folder through %s',
    async (cwd) => {
      mockWorkspace.capabilities.features = [
        'workspace_directory_delete',
        'workspace_qualified_rest_core',
      ];
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() =>
        root.render(
          <ArtifactWorkspaceTargetProbe revision={0} workspaceCwd={cwd} />,
        ),
      );
      await latestArtifactWorkspaceTarget!.actions.deleteDirectory!('folder');
      expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(cwd);
      expect(
        mockSecondaryWorkspaceActions.deleteWorkspaceDirectory,
      ).toHaveBeenCalledWith('folder');
    },
  );

  // 【補足】フォルダ削除の公開条件（機能フラグ・REST・SSH）と、撤回後は取得済み関数も拒否されること。
  it.each(['missing-capability', 'missing-rest', 'ssh', 'revoked'])(
    'gates folder deletion with %s',
    async (reason) => {
      mockWorkspace.capabilities.features = [
        'workspace_directory_delete',
        'workspace_qualified_rest_core',
      ];
      if (reason === 'missing-capability')
        mockWorkspace.capabilities.features = ['workspace_qualified_rest_core'];
      if (reason === 'missing-rest')
        mockWorkspace.capabilities.features = ['workspace_directory_delete'];
      if (reason === 'ssh')
        mockWorkspace.capabilities = {
          ...mockWorkspace.capabilities,
          workspaces: mockWorkspace.capabilities.workspaces.map((entry) =>
            entry.cwd === '/secondary'
              ? { ...entry, ssh: { host: 'remote', directory: '/remote' } }
              : entry,
          ),
        };
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
      if (reason !== 'revoked')
        expect(
          latestArtifactWorkspaceTarget!.actions.deleteDirectory,
        ).toBeUndefined();
      else {
        const remove = latestArtifactWorkspaceTarget!.actions.deleteDirectory!;
        mockWorkspace.capabilities.features = ['workspace_qualified_rest_core'];
        act(() => root.render(<ArtifactWorkspaceTargetProbe revision={1} />));
        await expect(remove('folder')).rejects.toThrow('no longer available');
      }
      expect(
        mockSecondaryWorkspaceActions.deleteWorkspaceDirectory,
      ).not.toHaveBeenCalled();
    },
  );

  // 【補足】フォルダ削除の実行中に所有者が消えたら結果を拒否すること。
  it('rejects a pending folder deletion after owner revocation', async () => {
    mockWorkspace.capabilities.features = [
      'workspace_directory_delete',
      'workspace_qualified_rest_core',
    ];
    let complete!: () => void;
    mockSecondaryWorkspaceActions.deleteWorkspaceDirectory.mockReturnValue(
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
    const pending =
      latestArtifactWorkspaceTarget!.actions.deleteDirectory!('folder');
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [],
    };
    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={1} />));
    complete();
    await expect(pending).rejects.toThrow('no longer available');
  });

  // 【補足】ファイル作成（空内容・mode: 'create' での書き込み）とディレクトリ作成が修飾付き所有者経由で行われること。
  it.each([
    ['/primary', 'file'],
    ['/secondary', 'file'],
    ['/primary', 'directory'],
    ['/secondary', 'directory'],
  ] as const)(
    'creates %s %s through the qualified owner',
    async (cwd, kind) => {
      mockWorkspace.capabilities.features = [
        'workspace_file_write',
        'workspace_directory_create',
        'workspace_qualified_rest_core',
      ];
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() =>
        root.render(
          <ArtifactWorkspaceTargetProbe revision={0} workspaceCwd={cwd} />,
        ),
      );
      if (kind === 'file')
        await latestArtifactWorkspaceTarget!.actions.createFile!('new.txt');
      else
        await latestArtifactWorkspaceTarget!.actions.createDirectory!('folder');
      expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(cwd);
      if (kind === 'file')
        expect(
          mockSecondaryWorkspaceActions.writeWorkspaceFile,
        ).toHaveBeenCalledWith({
          path: 'new.txt',
          content: '',
          mode: 'create',
        });
      else
        expect(
          mockSecondaryWorkspaceActions.createWorkspaceDirectory,
        ).toHaveBeenCalledWith('folder');
    },
  );

  // 【補足】ファイル作成は workspace_file_write、ディレクトリ作成は workspace_directory_create を個別に要求し、
  // REST フラグが無い場合や SSH では両方とも公開しないこと。
  it.each(['missing-file', 'missing-directory', 'missing-rest', 'ssh'])(
    'gates creation with %s',
    (reason) => {
      mockWorkspace.capabilities.features = [
        'workspace_file_write',
        'workspace_directory_create',
        'workspace_qualified_rest_core',
      ].filter(
        (feature) =>
          feature !==
          (reason === 'missing-file'
            ? 'workspace_file_write'
            : reason === 'missing-directory'
              ? 'workspace_directory_create'
              : reason === 'missing-rest'
                ? 'workspace_qualified_rest_core'
                : ''),
      );
      if (reason === 'ssh')
        mockWorkspace.capabilities = {
          ...mockWorkspace.capabilities,
          workspaces: mockWorkspace.capabilities.workspaces.map((entry) =>
            entry.cwd === '/secondary'
              ? { ...entry, ssh: { host: 'remote', directory: '/remote' } }
              : entry,
          ),
        };
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
      expect(Boolean(latestArtifactWorkspaceTarget!.actions.createFile)).toBe(
        reason === 'missing-directory',
      );
      expect(
        Boolean(latestArtifactWorkspaceTarget!.actions.createDirectory),
      ).toBe(reason === 'missing-file');
    },
  );

  // 【補足】作成要求中の権限撤回で、実行中・取得済みの作成が拒否されること。
  it.each(['capability', 'owner'])(
    'rejects stale creation after %s revocation',
    async (reason) => {
      mockWorkspace.capabilities.features = [
        'workspace_file_write',
        'workspace_directory_create',
        'workspace_qualified_rest_core',
      ];
      let finish!: () => void;
      mockSecondaryWorkspaceActions.writeWorkspaceFile.mockReturnValue(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
      const create = latestArtifactWorkspaceTarget!.actions.createFile!;
      const pending = create('new.txt');
      mockWorkspace.capabilities = {
        ...mockWorkspace.capabilities,
        ...(reason === 'capability'
          ? { features: [] }
          : {
              workspaces: mockWorkspace.capabilities.workspaces.filter(
                (entry) => entry.cwd !== '/secondary',
              ),
            }),
      };
      act(() => root.render(<ArtifactWorkspaceTargetProbe revision={1} />));
      finish();
      await expect(pending).rejects.toThrow(/no longer available/);
      await expect(create('another.txt')).rejects.toThrow(
        /no longer available/,
      );
      expect(
        mockSecondaryWorkspaceActions.writeWorkspaceFile,
      ).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】ディレクトリ一覧も修飾付き所有者（dirList）経由で取得し、主ワークスペースのレガシー経路（listDirectory）を使わないこと。
  it.each(['/primary', '/secondary'])(
    'lists directories through the advertised owner for %s',
    async (cwd) => {
      const listing = {
        kind: 'list',
        path: 'src',
        entries: [],
        truncated: false,
      };
      mockSecondaryWorkspaceActions.dirList.mockResolvedValue(listing);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() =>
        root.render(
          <ArtifactWorkspaceTargetProbe revision={0} workspaceCwd={cwd} />,
        ),
      );
      await expect(
        latestArtifactWorkspaceTarget?.actions.listDirectory('src'),
      ).resolves.toEqual(listing);
      expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(cwd);
      expect(mockSecondaryWorkspaceActions.dirList).toHaveBeenCalledWith('src');
      expect(mockWorkspaceActions.listDirectory).not.toHaveBeenCalled();
    },
  );

  // 【補足】ワークスペース一覧を持たない旧形式の capabilities のときだけ、主ワークスペースのレガシー経路を使うこと。
  it('keeps the primary directory route only for legacy capabilities', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/primary',
      features: [],
    } as unknown as typeof mockWorkspace.capabilities;
    const listing = { kind: 'list', path: '', entries: [], truncated: false };
    mockWorkspaceActions.listDirectory.mockResolvedValue(listing);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <ArtifactWorkspaceTargetProbe revision={0} workspaceCwd="/primary" />,
      ),
    );
    await expect(
      latestArtifactWorkspaceTarget?.actions.listDirectory(''),
    ).resolves.toEqual(listing);
    expect(mockWorkspaceActions.listDirectory).toHaveBeenCalledWith('');
    expect(mockWorkspace.client.workspaceByCwd).not.toHaveBeenCalled();
  });

  // 【補足】所有者 ID が置き換わったら（同じ cwd でも別のワークスペース）、実行中の一覧結果も取得済み関数も拒否すること。
  it('rejects a pending directory result and captured actions after owner replacement', async () => {
    let resolveRead:
      | ((value: {
          kind: string;
          path: string;
          entries: [];
          truncated: boolean;
        }) => void)
      | undefined;
    mockSecondaryWorkspaceActions.dirList.mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
    const actions = latestArtifactWorkspaceTarget!.actions;
    const read = actions.listDirectory('');
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: mockWorkspace.capabilities.workspaces.map((owner) =>
        owner.cwd === '/secondary' ? { ...owner, id: 'replacement-id' } : owner,
      ),
    };
    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={1} />));
    resolveRead?.({ kind: 'list', path: '', entries: [], truncated: false });
    await expect(read).rejects.toThrow(
      'Workspace artifact owner is no longer available',
    );
    await expect(actions.listDirectory('secret')).rejects.toThrow(
      'Workspace artifact owner is no longer available',
    );
    expect(mockSecondaryWorkspaceActions.dirList).toHaveBeenCalledTimes(1);
    expect(mockWorkspaceActions.listDirectory).not.toHaveBeenCalled();
  });

  // 【補足】内容が同じ capabilities の再取得（オブジェクトだけ新しい）では actions の同一性が保たれ、実行中の読み込みもそのまま成功すること。
  it('keeps an in-flight read across an equivalent capabilities refresh', async () => {
    let resolveRead:
      | ((file: { content: string; truncated: boolean }) => void)
      | undefined;
    mockSecondaryWorkspaceActions.readWorkspaceFile.mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
    const initialActions = latestArtifactWorkspaceTarget?.actions;
    const read = initialActions?.readWorkspaceFile('report.json');

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: mockWorkspace.capabilities.workspaces.map((entry) => ({
        ...entry,
      })),
    };
    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={1} />));

    expect(latestArtifactWorkspaceTarget?.actions).toBe(initialActions);
    resolveRead?.({ content: 'still-owned', truncated: false });
    await expect(read).resolves.toEqual({
      content: 'still-owned',
      truncated: false,
    });
  });

  // 【補足】所有者がいったん削除され同じ ID で再追加されても、削除前に始めた読み込みは復活させず拒否すること（新しい actions は別物になる）。
  it('does not revive an old read after the same owner is removed and re-added', async () => {
    let resolveRead:
      | ((file: { content: string; truncated: boolean }) => void)
      | undefined;
    mockSecondaryWorkspaceActions.readWorkspaceFile.mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
    const initialActions = latestArtifactWorkspaceTarget?.actions;
    const read = initialActions?.readWorkspaceFile('report.json');

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [mockWorkspace.capabilities.workspaces[0]!],
    };
    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={1} />));
    expect(latestArtifactWorkspaceTarget).toBeUndefined();

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [
        mockWorkspace.capabilities.workspaces[0]!,
        {
          id: 'secondary-id',
          cwd: '/secondary',
          primary: false,
          trusted: true,
        },
      ],
    };
    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={2} />));
    expect(latestArtifactWorkspaceTarget).toBeDefined();
    expect(latestArtifactWorkspaceTarget?.actions).not.toBe(initialActions);

    resolveRead?.({ content: 'stale-secret', truncated: false });
    await expect(read).rejects.toThrow(
      'Workspace artifact owner is no longer available',
    );
  });

  // 【補足】所有者の削除時に、テキスト読み込み・バイト読み込み・stat のすべての実行中要求が拒否されること。
  it('revokes every pending file read when its owner is removed', async () => {
    let resolveText:
      | ((file: { content: string; truncated: boolean }) => void)
      | undefined;
    let resolveBytes:
      | ((file: {
          contentBase64: string;
          offset: number;
          returnedBytes: number;
          sizeBytes: number;
        }) => void)
      | undefined;
    let resolveStat:
      | ((stat: { sizeBytes: number; modifiedMs: number }) => void)
      | undefined;
    mockSecondaryWorkspaceActions.readWorkspaceFile.mockReturnValue(
      new Promise((resolve) => {
        resolveText = resolve;
      }),
    );
    mockSecondaryWorkspaceActions.readWorkspaceFileBytes.mockReturnValue(
      new Promise((resolve) => {
        resolveBytes = resolve;
      }),
    );
    mockSecondaryWorkspaceActions.fileStat.mockReturnValue(
      new Promise((resolve) => {
        resolveStat = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={0} />));
    const actions = latestArtifactWorkspaceTarget?.actions;
    expect(actions).toBeDefined();
    const textRead = actions?.readWorkspaceFile('report.txt');
    const bytesRead = actions?.readFileBytes('report.bin', {
      offset: 0,
      maxBytes: 1024,
    });
    const statRead = actions?.stat('report.bin');

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [mockWorkspace.capabilities.workspaces[0]!],
    };
    act(() => root.render(<ArtifactWorkspaceTargetProbe revision={1} />));

    resolveText?.({ content: 'stale-text', truncated: false });
    resolveBytes?.({
      contentBase64: btoa('stale-bytes'),
      offset: 0,
      returnedBytes: 11,
      sizeBytes: 11,
    });
    resolveStat?.({ sizeBytes: 11, modifiedMs: 1 });
    await expect(textRead).rejects.toThrow(
      'Workspace artifact owner is no longer available',
    );
    await expect(bytesRead).rejects.toThrow(
      'Workspace artifact owner is no longer available',
    );
    await expect(statRead).rejects.toThrow(
      'Workspace artifact owner is no longer available',
    );
  });
});

// 【補足】「Add panel」ボタンでメニューを開くヘルパー。Radix のメニューは click ではなく pointerdown で開くため、そのイベントを送る。
function openAddMenu(container: HTMLElement) {
  const add = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  );
  act(() => {
    add?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  return add;
}

// 【補足】マイクロタスク（Promise の解決）を数回分進め、非同期の state 更新を act() 内で反映させる。
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

// jsdom completes FileReader reads via setImmediate, a macrotask the
// microtask-only flush() never drains.
//
// 日本語
// jsdom は FileReader の読み込み完了を setImmediate（マクロタスク）で通知するため、
// マイクロタスクしか進めない flush() では完了しない。そのためマクロタスクを複数回待つ。
async function flushPreview() {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
}

// 【補足】成果物（artifact）タブの詳細表示の検証。名前は code review だが、保存済み Web ページ、添付ファイル
// （Markdown/HTML/バイナリ/PDF）、リンク成果物、所有者不明時の fail closed、コードレビュー専用レンダラーへの
// 振り分けなど幅広く扱う。
describe('ArtifactPanel code review artifacts', () => {
  // 【補足】保存済み成果物の内容を、タブの sourceSessionId（成果物を作った元セッション）から readSessionArtifactContent で読み、iframe の srcdoc に表示すること。
  it('reads a saved artifact from the panel tab source session', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    mounted.push({ root, container });
    mockWorkspace.client.readSessionArtifactContent.mockResolvedValue(
      '<h1>Source session</h1>',
    );
    await act(async () =>
      root.render(
        artifactPanel(
          {
            ...linkArtifact(),
            kind: 'html',
            storage: 'published',
            metadata: { artifactType: 'web_preview_snapshot' },
          },
          {
            workspaceCwd: '/primary',
            workspaceId: 'primary-id',
            sourceSessionId: 'original-session',
          },
        ),
      ),
    );
    expect(
      mockWorkspace.client.readSessionArtifactContent,
    ).toHaveBeenCalledWith('original-session', linkArtifact().id, {
      clientId: undefined,
      signal: expect.any(AbortSignal),
    });
    expect(
      container
        .querySelector('iframe[title="Saved webpage version"]')
        ?.getAttribute('srcdoc'),
    ).toContain('Source session');
  });

  // 【補足】タブに成果物の形式アイコン（リンクなら link）が表示されること。
  it('uses the artifact format icon in the panel tab', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(artifactPanel(linkArtifact())));

    expect(
      container.querySelector('[role="tab"] [data-artifact-icon="link"]'),
    ).not.toBeNull();
  });

  // 【補足】タイトルが幅からはみ出す場合、ホバーで data-web-shell-title-overflow 属性とスクロール距離（scrollWidth - clientWidth = 100px）が設定されること。
  it('marks overflowing panel tab titles for hover scrolling', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(artifactPanel(linkArtifact())));

    const tab = container.querySelector<HTMLElement>('[role="tab"]')!;
    const title = tab.querySelector<HTMLElement>(
      '[data-web-shell-session-title]',
    )!;
    Object.defineProperty(title, 'clientWidth', { value: 80 });
    Object.defineProperty(title.firstElementChild, 'scrollWidth', {
      value: 180,
    });
    act(() =>
      tab.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );

    expect(title.hasAttribute('data-web-shell-title-overflow')).toBe(true);
    expect(
      title.style.getPropertyValue('--session-title-scroll-distance'),
    ).toBe('100px');
  });

  // 【補足】所有ワークスペース情報の無い成果物タブでは主ワークスペースへフォールバックせず読み込みもしない（秘密が表示されない）こと。
  it('fails closed when an artifact tab has no workspace owner', async () => {
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: 'PRIMARY_WORKSPACE_SECRET',
      truncated: false,
    });
    const artifact = codeReviewArtifact({ metadata: {} });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(artifactPanel(artifact, null)));
    await flush();

    expect(container.textContent).toContain(
      'This workspace may have been removed or the link is no longer valid.',
    );
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('PRIMARY_WORKSPACE_SECRET');
  });

  // 【補足】保存済み Web ページ版は所有者が無くても表示できること。
  it('renders a saved webpage version without a workspace owner', async () => {
    mockWorkspace.client.readSessionArtifactContent.mockResolvedValue(
      '<h1>Saved version</h1>',
    );
    const artifact = {
      ...linkArtifact(),
      kind: 'html',
      storage: 'published',
      metadata: { artifactType: 'web_preview_snapshot' },
    } as DaemonSessionArtifact;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    await act(async () => root.render(artifactPanel(artifact, null)));
    await flush();

    expect(
      container.querySelector('[data-web-shell-saved-preview]'),
    ).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain(
      'This workspace may have been removed',
    );
    expect(
      container
        .querySelector('iframe[title="Saved webpage version"]')
        ?.getAttribute('srcdoc'),
    ).toContain('Saved version');
  });

  // 【補足】ファイルタブでも所有者が無ければ fail closed すること。
  it('fails closed when a file tab has no workspace owner', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'file:missing-owner',
                kind: 'file',
                title: 'Missing owner',
                workspacePath: 'secret.txt',
                workspaceCwd: '/unknown',
                workspaceId: 'missing-id',
              },
            ]}
            activeTabId="file:missing-owner"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'This workspace may have been removed',
    );
    expect(mockWorkspaceActions.readFileBytes).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();
  });

  // 【補足】ここから添付ファイル（attachment タブ）。渡された Markdown をワークスペースから読まずにソース⇔プレビュー切り替えできること。
  it('switches supplied Markdown attachments from source to preview without reading the workspace', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'attachment:notes.md',
                kind: 'file',
                title: 'notes.md',
                workspacePath: 'notes.md',
                workspaceCwd: '/removed',
                workspaceId: 'removed-id',
                previewData: new Blob(['# Hello attachment'], {
                  type: 'text/markdown',
                }),
                previewMimeType: 'text/markdown',
                previewOnly: true,
              },
            ]}
            activeTabId="attachment:notes.md"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    await flush();

    expect(
      container.querySelector('[role="tab"] [data-file-type-icon="md"]'),
    ).not.toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('.cm-content')?.textContent).toContain(
      '# Hello attachment',
    );
    act(() => {
      (
        container.querySelector(
          'button[aria-label="Preview"]',
        ) as HTMLButtonElement
      ).click();
    });
    await flush();
    expect(container.querySelector('h1')?.textContent).toBe('Hello attachment');
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】渡された HTML テキストのソース⇔プレビュー切り替え。
  it('switches supplied HTML text from source to preview', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'attachment:page.html',
                kind: 'file',
                title: 'page.html',
                workspacePath: 'page.html',
                attachmentId: 'page.html',
                previewContent: '<h1>Attachment page</h1>',
                previewMimeType: 'text/html',
                previewOnly: true,
              },
            ]}
            activeTabId="attachment:page.html"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    await flush();

    expect(container.querySelector('.cm-content')?.textContent).toContain(
      '<h1>Attachment page</h1>',
    );
    act(() => {
      (
        container.querySelector(
          'button[aria-label="Preview"]',
        ) as HTMLButtonElement
      ).click();
    });
    await flush();
    expect(
      new DOMParser()
        .parseFromString(container.querySelector('iframe')!.srcdoc, 'text/html')
        .querySelector('iframe')!.srcdoc,
    ).toContain('<h1>Attachment page</h1>');
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】ソース添付の HTML はテキスト表示のままにし、実行可能なプレビュー（iframe）を出さないこと。
  it('keeps HTML source attachments in text mode without an executable preview', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'attachment:page.html',
                kind: 'file',
                title: 'page.html',
                workspacePath: 'page.html',
                attachmentId: 'page.html',
                previewContent: '<h1>Attachment page</h1>',
                previewMimeType: 'text/html',
                previewOnly: true,
                sourcePreview: true,
              },
            ]}
            activeTabId="attachment:page.html"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    await flush();

    expect(container.querySelector('.cm-content')?.textContent).toContain(
      '<h1>Attachment page</h1>',
    );
    expect(container.querySelector('button[aria-label="Preview"]')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】バイナリ添付では「非対応」状態を明示すること。
  it('shows a clear unsupported state for binary attachments', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'attachment:report.xls',
                kind: 'file',
                title: 'report.xls',
                workspacePath: 'report.xls',
                previewData: new Blob(['PK'], {
                  type: 'application/vnd.ms-excel',
                }),
                previewMimeType: 'application/vnd.ms-excel',
                previewOnly: true,
              },
            ]}
            activeTabId="attachment:report.xls"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    await flush();

    expect(container.textContent).toContain(
      'Preview is not available for this file type.',
    );
    expect(container.querySelector('.cm-content')).toBeNull();
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】バイナリ添付をダウンロードでき、使用後に blob URL を解放（revokeObjectURL）すること。
  it('downloads binary source attachments and releases their blob URL', async () => {
    const revoke = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:source-binary'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revoke,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'attachment:report.xls',
                kind: 'file',
                title: 'report.xls',
                workspacePath: 'report.xls',
                previewData: new Blob(['PK'], {
                  type: 'application/vnd.ms-excel',
                }),
                previewMimeType: 'application/vnd.ms-excel',
                previewOnly: true,
                sourcePreview: true,
              },
            ]}
            activeTabId="attachment:report.xls"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    await flush();

    expect(container.textContent).toContain(
      'Preview is not available for this file type.',
    );
    expect(container.querySelector('.cm-content')).toBeNull();
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
    const download = container.querySelector<HTMLAnchorElement>(
      'a[download="report.xls"]',
    );
    expect(download?.href).toBe('blob:source-binary');
    act(() => root.render(null));
    expect(revoke).toHaveBeenCalledWith('blob:source-binary');
  });

  // 【補足】PDF 添付（MIME が application/pdf でも octet-stream でも）をブラウザの PDF プレビューで開くこと。
  it.each(['application/pdf', 'application/octet-stream'])(
    'opens PDF attachments in the browser PDF preview with %s',
    async (mimeType) => {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: vi.fn(() => 'blob:attachment-pdf'),
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: vi.fn(),
      });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });

      act(() =>
        root.render(
          <I18nProvider language="en">
            <ArtifactPanel
              artifacts={[]}
              tabs={[
                {
                  id: 'attachment:report.pdf',
                  kind: 'file',
                  title: 'report.pdf',
                  workspacePath: 'report.pdf',
                  previewData: new Blob(['%PDF-1.7'], {
                    type: mimeType,
                  }),
                  previewMimeType: mimeType,
                  previewOnly: true,
                },
              ]}
              activeTabId="attachment:report.pdf"
              reviewChanges={[]}
              selectedReviewPath={null}
              onSelectTab={() => {}}
              onCloseTab={() => {}}
              onOpenFilePreview={() => {}}
              onClose={() => {}}
            />
          </I18nProvider>,
        ),
      );
      await flush();

      expect(
        container.querySelector<HTMLIFrameElement>('iframe')?.src,
      ).toContain('blob:attachment-pdf');
      expect(container.querySelector('.cm-content')).toBeNull();
      expect(mockWorkspaceActions.readFileBytes).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
    },
  );

  // 【補足】code_review メタデータを持つ利用可能な成果物が専用レンダラーで表示され（汎用エディタ .cm-editor ではない）、文書全体を読むこと。
  it('dispatches an available workspace artifact to the dedicated renderer', async () => {
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: validCodeReviewDocument,
      truncated: false,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(artifactPanel(codeReviewArtifact())));
    await flush();

    expect(container.textContent).toContain('Authoritative verdict');
    expect(container.textContent).toContain('Verdict: Approve');
    expect(container.querySelector('.cm-editor')).toBeNull();
    // The dedicated renderer reads the whole document, so it passes no window.
    // 専用レンダラーは文書全体を読むので、読み込み範囲（window）を渡さない（第 2 引数が undefined）。
    expect(mockWorkspaceActions.readWorkspaceFile).toHaveBeenCalledWith(
      '.qwen/reviews/review.json',
      undefined,
    );
  });

  // 【補足】StrictMode では effect が「実行→後始末→再実行」と 2 回走るが、それでも正しく読み込めること。
  it('loads an artifact under StrictMode effect replay', async () => {
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: validCodeReviewDocument,
      truncated: false,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <StrictMode>{artifactPanel(codeReviewArtifact())}</StrictMode>,
      ),
    );
    await flush();

    expect(container.textContent).toContain('Authoritative verdict');
    expect(container.textContent).not.toContain(
      'Workspace artifact owner is no longer available',
    );
  });

  // 【補足】changed/missing 状態の成果物は「正式な（authoritative）」レビュー結果として表示しないこと。
  it.each(['changed', 'missing'] as const)(
    'does not render a %s artifact as authoritative',
    async (status) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });

      act(() => root.render(artifactPanel(codeReviewArtifact({ status }))));
      await flush();

      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        status,
      );
      expect(container.textContent).not.toContain('Authoritative verdict');
      expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
    },
  );

  // 【補足】コードレビュー成果物はワークスペース保存（storage: 'workspace'）でなければ専用表示しないこと。
  it('requires code review artifacts to use workspace storage', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel(
          codeReviewArtifact({
            storage: 'external_url',
            workspacePath: undefined,
          }),
        ),
      ),
    );
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'workspace files',
    );
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】external_url のリンク成果物は、デスクトップ版（Tauri。window.__TAURI__ がある環境）の外部オープナー経由で開くこと。
  it('opens external_url link artifacts through the desktop opener', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(artifactPanel(linkArtifact())));
    await flush();

    const button = Array.from(container.querySelectorAll('a')).find(
      (el) => el.textContent === 'Open link',
    );
    expect(button).toBeTruthy();
    expect(button!.getAttribute('href')).toBe(
      'https://github.com/QwenLM/qwen-code/issues/9059',
    );
    expect(button!.getAttribute('target')).toBe('_blank');
    act(() => {
      button!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/QwenLM/qwen-code/issues/9059',
    });
  });

  // 【補足】修飾キー付きのクリックでもデスクトップのオープナー経由になること。
  it('routes modified external_url link clicks through the desktop opener', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(artifactPanel(linkArtifact())));
    await flush();

    const button = Array.from(container.querySelectorAll('a')).find(
      (el) => el.textContent === 'Open link',
    );
    expect(button).toBeTruthy();
    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 1,
      ctrlKey: true,
    });
    act(() => {
      button!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/QwenLM/qwen-code/issues/9059',
    });
  });

  // 【補足】リンクを開けなかった場合はエラーのトースト表示を要求する（TOAST_REQUEST_EVENT を発火する）こと。
  it('requests an error toast when opening a link artifact fails', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('no browser'));
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    const toasts: ToastRequestDetail[] = [];
    const onToast = (e: Event) =>
      toasts.push((e as CustomEvent<ToastRequestDetail>).detail);
    window.addEventListener(TOAST_REQUEST_EVENT, onToast);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(artifactPanel(linkArtifact())));
    await flush();

    const button = Array.from(container.querySelectorAll('a')).find(
      (el) => el.textContent === 'Open link',
    );
    expect(button).toBeTruthy();
    act(() => {
      button!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    await flush();
    window.removeEventListener(TOAST_REQUEST_EVENT, onToast);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].tone).toBe('error');
    expect(toasts[0].message).toContain('no browser');
  });

  // 【補足】相対 URL のリンクは通常のアンカー動作のまま（preventDefault しない）であること。
  it('keeps relative link artifacts on the native anchor path', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(artifactPanel({ ...linkArtifact(), url: '#artifact' })),
    );
    await flush();

    const button = Array.from(container.querySelectorAll('a')).find(
      (el) => el.textContent === 'Open link',
    );
    expect(button).toBeTruthy();
    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    act(() => {
      button!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  // 【補足】通常の JSON 成果物は汎用エディタで表示されること。
  it('still sends an ordinary JSON artifact to the generic editor', async () => {
    // The regression the early `return` in the dispatch can cause: an
    // artifact WITHOUT the code_review metadata must keep reaching the
    // generic file preview, not the dedicated renderer.
    //
    // 日本語
    // 振り分け処理の早期 return が起こしうる回帰の検証: code_review メタデータを持たない成果物は、
    // 専用レンダラーではなく汎用ファイルプレビューに届き続けなければならない。
    mockWorkspaceActions.stat.mockResolvedValue({
      kind: 'stat',
      path: '.qwen/reviews/review.json',
      type: 'file',
      sizeBytes: 2,
      modifiedMs: 1,
    });
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: '{}',
      truncated: false,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(artifactPanel(codeReviewArtifact({ metadata: {} }))));
    await flush();

    expect(container.querySelector('.cm-editor')).not.toBeNull();
    expect(container.textContent).not.toContain('Authoritative verdict');
    expect(mockWorkspaceActions.readWorkspaceFile).toHaveBeenCalledWith(
      '.qwen/reviews/review.json',
      { maxBytes: 256 * 1024 },
    );
  });

  // 【補足】読み込み中に所有ワークスペースが置き換わったら、その結果を破棄すること。
  it('discards a pending read when its workspace owner is replaced', async () => {
    let resolveRead:
      | ((file: { content: string; truncated: boolean }) => void)
      | undefined;
    mockSecondaryWorkspaceActions.readWorkspaceFile.mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const artifact = codeReviewArtifact({ metadata: {} });
    const owner = {
      workspaceCwd: '/secondary',
      workspaceId: 'secondary-id',
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(artifactPanel(artifact, owner)));
    await flush();
    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/secondary',
    );

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [
        mockWorkspace.capabilities.workspaces[0]!,
        {
          id: 'secondary-replacement-id',
          cwd: '/secondary',
          primary: false,
          trusted: true,
        },
      ],
    };
    act(() => root.render(artifactPanel(artifact, owner)));
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'removed',
    );

    await act(async () => {
      resolveRead?.({ content: 'REMOVED_WORKSPACE_SECRET', truncated: false });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('REMOVED_WORKSPACE_SECRET');
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });
});

// 【補足】スケジュール済みタスク（cron 等で定期実行されるプロンプト）の詳細タブの検証。
// - durable（永続）タスクは所属ワークスペースの ID で修飾した経路でのみ読み込み・更新・削除し、
//   別ワークスペースや別セッションのデータを混ぜない。
// - ライブスナップショット（liveDurableScheduledTasks / liveSessionScheduledTasks）と一覧読み込み
//   （listScheduledTasks）が競合しても、削除済みタスクが復活しないこと。
// - セッション単位（非永続）タスクの停止、所有者不明時の fail closed、編集中の下書き保持なども確認する。
describe('ArtifactPanel scheduled-task ownership', () => {
  // 【補足】durable タスクを secondary ワークスペースの経路で読み込むこと。
  it('loads a durable task through its secondary workspace route', async () => {
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(scheduledTaskPanel()));
    await flush();

    expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalledWith(
      'secondary-id',
    );
  });

  // 【補足】更新・削除がタスクの workspaceId で修飾した経路だけで行われること。
  it('updates and deletes only through the task workspace id', async () => {
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);
    mockWorkspaceActions.updateScheduledTask.mockResolvedValue({
      ...secondaryScheduledTask,
      enabled: false,
    });
    mockWorkspaceActions.deleteScheduledTask.mockResolvedValue(undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(scheduledTaskPanel()));
    await flush();

    const disable = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Disable',
    );
    await act(async () => {
      disable?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledWith(
      'cron-secondary',
      { enabled: false },
      'secondary-id',
      'active-session',
    );

    const openDelete = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Delete',
    );
    act(() => openDelete?.click());
    const confirmDelete = Array.from(document.body.querySelectorAll('button'))
      .filter((button) => button.textContent?.trim() === 'Delete')
      .at(-1);
    await act(async () => {
      confirmDelete?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.deleteScheduledTask).toHaveBeenCalledWith(
      'cron-secondary',
      'secondary-id',
      'active-session',
    );
  });

  // 【補足】別のタスクの変更応答が返っても、表示中の所有タスクを置き換えないこと。
  it('rejects a foreign mutation response without replacing the owned task', async () => {
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);
    mockWorkspaceActions.updateScheduledTask.mockResolvedValue({
      ...secondaryScheduledTask,
      sessionId: 'foreign-session',
      enabled: false,
      prompt: 'FOREIGN REBIND',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(scheduledTaskPanel()));
    await flush();
    const disable = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Disable',
    );
    await act(async () => {
      disable?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain('FOREIGN REBIND');
    expect(container.textContent).toContain(
      'The selected workspace is unavailable or untrusted',
    );
    const edit = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Edit',
    );
    act(() => edit?.click());
    expect(document.body.querySelector('textarea')?.value).toBe(
      'secondary only',
    );
  });

  // 【補足】保存要求中にライブ更新が届いても、確定した保存が完了扱いになること。
  it('completes a confirmed save after a live update during its request', async () => {
    const pendingUpdate = Promise.withResolvers<DaemonScheduledTask>();
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);
    mockWorkspaceActions.updateScheduledTask.mockImplementation(
      () => pendingUpdate.promise,
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(scheduledTaskPanel()));
    await flush();
    const edit = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Edit',
    );
    act(() => edit?.click());
    const textarea = document.body.querySelector('textarea');
    expect(textarea?.value).toBe('secondary only');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(textarea, 'unsaved draft');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const save = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    act(() => save?.click());
    expect(save?.disabled).toBe(true);

    act(() =>
      root.render(
        scheduledTaskPanel({
          task: { prompt: 'server C' },
          liveDurableScheduledTasks: [
            {
              scope: 'durable',
              id: secondaryScheduledTask.id,
              title: secondaryScheduledTask.name ?? 'Session task',
              prompt: 'server C',
              cronExpr: secondaryScheduledTask.cron,
              recurring: true,
              enabled: true,
              createdAt: secondaryScheduledTask.createdAt,
              lastFiredAt: secondaryScheduledTask.lastFiredAt,
              nextRunAt: secondaryScheduledTask.nextRunAt,
              gate: null,
              workspaceId: 'secondary-id',
              task: { ...secondaryScheduledTask, prompt: 'server C' },
            },
          ],
        }),
      ),
    );
    await flush();
    expect(textarea?.value).toBe('unsaved draft');

    await act(async () => {
      pendingUpdate.resolve({
        ...secondaryScheduledTask,
        cron: '0 9 * * *',
        prompt: 'confirmed save',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledWith(
      'cron-secondary',
      expect.objectContaining({ prompt: 'unsaved draft' }),
      'secondary-id',
      'active-session',
    );
    expect(document.body.querySelector('textarea')).toBeNull();
    expect(container.textContent).toContain('confirmed save');
  });

  // 【補足】同じ ID でも別セッションのタスクなら詳細を埋めない（hydrate しない）こと。
  it('does not hydrate a same-id task from a different session', async () => {
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      { ...secondaryScheduledTask, sessionId: 'foreign-session' },
    ]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        scheduledTaskPanel({
          sourceSessionId: 'owner-session',
          liveSessionScheduledTasksOwnerSessionId: 'owner-session',
        }),
      ),
    );
    await flush();

    expect(container.textContent).toContain('live status is unavailable');
    for (const label of ['Edit', 'Enable', 'Delete']) {
      expect(
        Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === label,
        )?.disabled,
      ).toBe(true);
    }
    expect(mockWorkspaceActions.updateScheduledTask).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.deleteScheduledTask).not.toHaveBeenCalled();
  });

  // 【補足】確認済みの削除が、所有者プロバイダーの再構築後も保持されること。
  it('retains an acknowledged detail deletion across owner providers rebuilding', async () => {
    const onDurableScheduledTaskDeleted = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);

    act(() =>
      root.render(scheduledTaskPanel({ onDurableScheduledTaskDeleted })),
    );
    await flush();
    const openDelete = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Delete',
    );
    act(() => openDelete?.click());
    const confirmDelete = Array.from(document.body.querySelectorAll('button'))
      .filter((button) => button.textContent?.trim() === 'Delete')
      .at(-1);
    await act(async () => {
      confirmDelete?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onDurableScheduledTaskDeleted).toHaveBeenCalledWith(
      'cron-secondary',
      'secondary-id',
      'active-session',
    );
    expect(container.textContent).toContain('has been deleted');
    mockWorkspace.capabilities = { ...mockWorkspace.capabilities };
    act(() =>
      root.render(scheduledTaskPanel({ onDurableScheduledTaskDeleted })),
    );
    await flush();
    expect(container.textContent).toContain('has been deleted');
    expect(container.textContent).toContain('secondary only');
    expect(mockWorkspaceActions.deleteScheduledTask).toHaveBeenCalledOnce();
  });

  // 【補足】編集中の下書きと確定した保存が、ライブ更新を受けても失われないこと。
  it('retains a draft and a confirmed save through live refreshes', async () => {
    const liveEntry = (prompt: string): SessionDurableScheduledTask => ({
      scope: 'durable',
      id: secondaryScheduledTask.id,
      title: secondaryScheduledTask.name ?? prompt,
      prompt,
      cronExpr: secondaryScheduledTask.cron,
      recurring: true,
      enabled: true,
      createdAt: secondaryScheduledTask.createdAt,
      lastFiredAt: secondaryScheduledTask.lastFiredAt,
      nextRunAt: secondaryScheduledTask.nextRunAt,
      gate: null,
      workspaceId: 'secondary-id',
      task: { ...secondaryScheduledTask, prompt },
    });
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);
    mockWorkspaceActions.updateScheduledTask.mockResolvedValue({
      ...secondaryScheduledTask,
      prompt: 'confirmed save',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const options = {
      sourceSessionId: 'active-session',
      liveSessionScheduledTasksOwnerSessionId: 'active-session',
    };

    act(() =>
      root.render(
        scheduledTaskPanel({
          ...options,
          liveDurableScheduledTasks: [liveEntry('server A')],
        }),
      ),
    );
    await flush();
    const edit = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Edit',
    );
    act(() => edit?.click());
    const textarea = document.body.querySelector('textarea');
    expect(textarea?.value).toBe('server A');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(textarea, 'unsaved draft');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(textarea?.value).toBe('unsaved draft');

    await act(async () => {
      root.render(
        scheduledTaskPanel({
          ...options,
          task: { prompt: 'server C' },
          liveDurableScheduledTasks: [liveEntry('server C')],
        }),
      );
      await Promise.resolve();
    });
    expect(textarea?.value).toBe('unsaved draft');

    const save = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Save',
    );
    await act(async () => {
      save!.click();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledWith(
      'cron-secondary',
      expect.objectContaining({ prompt: 'unsaved draft' }),
      'secondary-id',
      'active-session',
    );
    expect(container.textContent).toContain('confirmed save');
  });

  // 【補足】古いライブ操作は、対応スナップショットからそのタスクが消えて初めて無効化すること。
  it('retires stale live controls only after a supported snapshot loses that task', async () => {
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const button = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (candidate) => candidate.textContent?.trim() === label,
      );
    const options = {
      sourceSessionId: 'active-session',
      liveSessionScheduledTasksOwnerSessionId: 'active-session',
    };

    act(() => root.render(scheduledTaskPanel(options)));
    await flush();
    act(() =>
      root.render(
        scheduledTaskPanel({
          ...options,
          liveDurableScheduledTasks: [],
          hasLiveDurableScheduledSnapshot: false,
        }),
      ),
    );
    await flush();
    expect(button('Disable')).toBeDefined();

    act(() =>
      root.render(
        scheduledTaskPanel({
          ...options,
          liveDurableScheduledTasks: [],
          hasLiveDurableScheduledSnapshot: true,
        }),
      ),
    );
    await flush();
    expect(container.textContent).toContain('live status is unavailable');
    expect(button('Edit')?.disabled).toBe(true);
    expect(button('Enable')?.disabled).toBe(true);
    expect(button('Delete')?.disabled).toBe(true);
    expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalledOnce();
  });

  // 【補足】アクティブセッションで作られた既定の未バインド durable タスクを読み込み・編集できること。
  it('hydrates and edits a default unbound durable task created in the active session', async () => {
    const unboundTask = {
      ...secondaryScheduledTask,
      id: 'cron-secondary',
      workspaceId: 'secondary-id',
      sessionId: null,
      prompt: 'Default unbound durable prompt',
    };
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([unboundTask]);
    mockWorkspaceActions.updateScheduledTask.mockResolvedValue({
      ...unboundTask,
      prompt: 'Updated unbound prompt',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        scheduledTaskPanel({
          sourceSessionId: 'active-session',
          liveSessionScheduledTasksOwnerSessionId: 'active-session',
          liveDurableScheduledTasks: [],
          hasLiveDurableScheduledSnapshot: true,
          task: {
            id: unboundTask.id,
            prompt: unboundTask.prompt,
          },
        }),
      ),
    );
    await flush();

    expect(container.textContent).not.toContain('live status is unavailable');
    const editBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    );
    expect(editBtn).toBeDefined();
    expect(editBtn?.disabled).toBe(false);

    act(() => editBtn!.click());
    await flush();
    const promptInput =
      document.body.querySelector<HTMLTextAreaElement>('textarea');
    expect(promptInput).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(promptInput, 'Updated unbound prompt');
      promptInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    );
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn!.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledWith(
      unboundTask.id,
      expect.objectContaining({ prompt: 'Updated unbound prompt' }),
      'secondary-id',
      null,
    );
  });

  // 【補足】正式なセッションスナップショットに無いバインド済みタスクを、遅れて届いた一覧応答で復活させないこと（Edit が無効のまま）。
  it('does not let a late loadTask response resurrect a bound task absent from the authoritative session snapshot', async () => {
    let resolveLoad!: (tasks: DaemonScheduledTask[]) => void;
    const delayedLoad = new Promise<DaemonScheduledTask[]>((resolve) => {
      resolveLoad = resolve;
    });
    mockWorkspaceActions.listScheduledTasks.mockReturnValueOnce(delayedLoad);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const options = {
      sourceSessionId: 'active-session',
      liveSessionScheduledTasksOwnerSessionId: 'active-session',
    };

    act(() =>
      root.render(
        scheduledTaskPanel({
          ...options,
          liveDurableScheduledTasks: [],
          hasLiveDurableScheduledSnapshot: false,
        }),
      ),
    );
    await flush();

    // Authoritative empty session snapshot arrives before the stale list load settles.
    // 正式な（空の）セッションスナップショットが、古い一覧読み込みの完了より先に届く。
    act(() =>
      root.render(
        scheduledTaskPanel({
          ...options,
          liveDurableScheduledTasks: [],
          hasLiveDurableScheduledSnapshot: true,
        }),
      ),
    );
    await flush();

    // Stale list response carrying the deleted bound task arrives later.
    // 削除済みのバインド済みタスクを含む古い一覧応答が後から届く。
    await act(async () => {
      resolveLoad([secondaryScheduledTask]);
      await delayedLoad;
    });
    await flush();

    expect(container.textContent).toContain('live status is unavailable');
    const editBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    );
    expect(editBtn?.disabled).toBe(true);
  });

  // 【補足】keepalive によって専用セッションへ引き取られた（adopt）後でも、既定の未バインド durable タスクを読み込み・保存できること（開く前 / 保存前の 2 パターン）。
  it.each(['adopted-before-open', 'adopted-before-save'] as const)(
    'hydrates and saves a default unbound durable task even after keepalive adopts it into a dedicated session (%s)',
    async (timing) => {
      const dedicatedSessionId = 'dedicated-task-session-uuid';
      const unboundBeforeAdopt = {
        ...secondaryScheduledTask,
        id: 'cron-secondary',
        workspaceId: 'secondary-id',
        sessionId: null,
        prompt: 'Default unbound durable prompt',
      };
      const adoptedTask = {
        ...unboundBeforeAdopt,
        sessionId: dedicatedSessionId,
      };
      if (timing === 'adopted-before-open') {
        mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
          adoptedTask,
        ]);
      } else {
        mockWorkspaceActions.listScheduledTasks
          .mockResolvedValueOnce([unboundBeforeAdopt])
          .mockResolvedValue([adoptedTask]);
      }
      mockWorkspaceActions.updateScheduledTask.mockResolvedValue({
        ...adoptedTask,
        prompt: 'Saved after keepalive adoption',
      });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() =>
        root.render(
          scheduledTaskPanel({
            sourceSessionId: 'creating-session',
            liveSessionScheduledTasksOwnerSessionId: 'creating-session',
            liveDurableScheduledTasks: [],
            hasLiveDurableScheduledSnapshot: true,
            task: {
              id: adoptedTask.id,
              prompt: adoptedTask.prompt,
              unboundCreation: true,
            },
          }),
        ),
      );
      await flush();

      expect(container.textContent).not.toContain('live status is unavailable');
      const editBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Edit',
      );
      expect(editBtn?.disabled).toBe(false);

      act(() => editBtn!.click());
      await flush();
      const promptInput =
        document.body.querySelector<HTMLTextAreaElement>('textarea');
      expect(promptInput).not.toBeNull();
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )?.set;
        setter?.call(promptInput, 'Saved after keepalive adoption');
        promptInput!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const saveBtn = Array.from(document.body.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Save',
      );
      await act(async () => {
        saveBtn!.click();
        await Promise.resolve();
      });
      await flush();

      expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledWith(
        adoptedTask.id,
        expect.objectContaining({ prompt: 'Saved after keepalive adoption' }),
        'secondary-id',
        dedicatedSessionId,
      );
      expect(container.textContent).toContain('Saved after keepalive adoption');
    },
  );

  // 【補足】別ワークスペースの空スナップショットを、secondary の durable タブの削除と誤認しないこと。
  it('does not treat another workspace empty live snapshot as deleting a secondary durable tab', async () => {
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'scheduled-task:secondary:cross-ws',
                kind: 'scheduled_task',
                title: 'Scheduled Tasks',
                workspaceCwd: '/secondary',
                workspaceId: 'secondary-id',
                sourceSessionId: 'active-session',
                task: {
                  id: secondaryScheduledTask.id,
                  toolCallId: 'cron-cross-ws',
                  title: 'Secondary task',
                  cron: secondaryScheduledTask.cron,
                  prompt: secondaryScheduledTask.prompt,
                  recurring: true,
                  durable: true,
                  workspaceId: 'secondary-id',
                },
              },
            ]}
            activeTabId="scheduled-task:secondary:cross-ws"
            reviewChanges={[]}
            selectedReviewPath={null}
            liveDurableScheduledTasks={[]}
            liveDurableScheduledTasksWorkspaceId={null}
            hasLiveDurableScheduledSnapshot={true}
            liveSessionScheduledTasksOwnerSessionId="active-session"
            open={true}
            onClose={vi.fn()}
            onSelectTab={vi.fn()}
            onCloseTab={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    await flush();

    expect(container.textContent).not.toContain('live status is unavailable');
    const editBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    );
    expect(editBtn?.disabled).toBe(false);
  });

  // 【補足】未信頼（trusted: false）の primary ワークスペースのタスクには要求を一切送らないこと。
  it('rejects an untrusted primary durable task without issuing a request', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: mockWorkspace.capabilities.workspaces?.map((entry, index) =>
        index === 0 ? { ...entry, trusted: false } : entry,
      ),
    };
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      { ...secondaryScheduledTask, workspaceId: undefined },
    ]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        scheduledTaskPanel({
          workspaceCwd: '/primary',
          workspaceId: undefined,
        }),
      ),
    );
    await flush();

    expect(mockWorkspaceActions.listScheduledTasks).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'This workspace may have been removed or the link is no longer valid.',
    );
    for (const label of ['Edit', 'Enable', 'Delete']) {
      expect(
        Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === label,
        ),
      ).toBeUndefined();
    }
    expect(container.textContent).not.toContain(
      'Scheduled task workspace owner no longer matches',
    );
  });

  // 【補足】所有ワークスペースが利用できない durable タスクは fail closed すること。
  it('fails closed for a durable task whose workspace owner is unavailable', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        scheduledTaskPanel({
          workspaceCwd: '/unknown',
          workspaceId: 'missing-id',
          task: { workspaceId: 'missing-id' },
        }),
      ),
    );
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'This workspace may have been removed',
    );
    expect(mockWorkspaceActions.listScheduledTasks).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.updateScheduledTask).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.deleteScheduledTask).not.toHaveBeenCalled();
  });

  // 【補足】ツール呼び出し ID によるフォールバック表示を「削除された durable タスク」と表示しないこと。
  it('does not call a fallback tool-call id a deleted durable task', async () => {
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        scheduledTaskPanel({
          task: {
            id: 'cron-call',
            toolCallId: 'cron-call',
            prompt: 'history without structured id',
          },
        }),
      ),
    );
    await flush();

    expect(container.textContent).toContain('history without structured id');
    expect(container.textContent).not.toContain('has been deleted');
    expect(mockWorkspaceActions.listScheduledTasks).not.toHaveBeenCalled();
    const edit = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Edit',
    );
    expect(edit?.disabled).toBe(true);
  });

  // 【補足】セッション単位のタスクスナップショットは所有ワークスペース無しでも表示できること。
  it('shows a session-scoped task snapshot without a workspace owner', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        scheduledTaskPanel({
          workspaceCwd: '/unknown',
          workspaceId: 'missing-id',
          task: {
            id: 'session-task',
            durable: false,
            prompt: 'local session snapshot',
            workspaceId: 'missing-id',
          },
        }),
      ),
    );
    await flush();

    expect(container.textContent).toContain('session-scoped scheduled task');
    expect(container.textContent).toContain('local session snapshot');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(mockWorkspaceActions.listScheduledTasks).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース target に actions が無いときは durable の変更操作を出さないこと。
  it('does not expose durable mutations when the workspace target has no actions', async () => {
    const capability = {
      workspaceCwd: '/primary',
      workspaces: [
        {
          id: 'primary-id',
          cwd: '/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'new-registration',
          cwd: '/secondary',
          primary: false,
          trusted: true,
        },
      ],
    };
    const liveTask = {
      ...secondaryScheduledTask,
      enabled: true,
      sessionId: 'active-session',
    };
    mockWorkspace.capabilities = capability;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        scheduledTaskPanel({
          sourceSessionId: 'active-session',
          liveSessionScheduledTasksOwnerSessionId: 'active-session',
          liveDurableScheduledTasks: [
            {
              scope: 'durable',
              id: liveTask.id,
              title: liveTask.name ?? liveTask.prompt,
              prompt: liveTask.prompt,
              cronExpr: liveTask.cron,
              recurring: liveTask.recurring,
              enabled: true,
              createdAt: liveTask.createdAt,
              lastFiredAt: liveTask.lastFiredAt,
              nextRunAt: liveTask.nextRunAt,
              gate: null,
              workspaceId: 'secondary-id',
              task: liveTask,
            },
          ],
          hasLiveDurableScheduledSnapshot: true,
        }),
      ),
    );
    await flush();
    const byLabel = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (candidate) => candidate.textContent === label,
      );
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        'This workspace may have been removed or the link is no longer valid.',
      ),
    );
    for (const label of ['Edit', 'Enable', 'Disable', 'Delete']) {
      expect(byLabel(label)).toBeUndefined();
    }
  });

  // 【補足】単一ワークスペースの旧形式では、スケジュール済みタスクの経路を修飾しないこと。
  it('keeps legacy single-workspace scheduled-task routes unqualified', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/primary',
    } as typeof mockWorkspace.capabilities;
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);
    mockWorkspaceActions.updateScheduledTask.mockResolvedValue({
      ...secondaryScheduledTask,
      enabled: false,
    });
    mockWorkspaceActions.deleteScheduledTask.mockResolvedValue(undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        scheduledTaskPanel({
          workspaceCwd: '/primary',
          workspaceId: undefined,
          task: { workspaceId: undefined },
        }),
      ),
    );
    await flush();
    expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalledWith(
      undefined,
    );

    const disable = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Disable',
    );
    await act(async () => {
      disable?.click();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledWith(
      'cron-secondary',
      { enabled: false },
      undefined,
      'active-session',
    );

    const openDelete = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Delete',
    );
    act(() => openDelete?.click());
    const confirmDelete = Array.from(document.body.querySelectorAll('button'))
      .filter((button) => button.textContent?.trim() === 'Delete')
      .at(-1);
    await act(async () => {
      confirmDelete?.click();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.deleteScheduledTask).toHaveBeenCalledWith(
      'cron-secondary',
      undefined,
      'active-session',
    );
  });

  // 【補足】保存・有効切替・削除の各変更後に、保留中の再読み込みが確定すること。
  it.each(['save', 'toggle', 'delete'] as const)(
    'settles a pending reload after a %s mutation',
    async (mutation) => {
      let resolveReload: ((tasks: DaemonScheduledTask[]) => void) | undefined;
      mockWorkspaceActions.listScheduledTasks
        .mockResolvedValueOnce([secondaryScheduledTask])
        .mockReturnValueOnce(
          new Promise((resolve) => {
            resolveReload = resolve;
          }),
        );
      const updatedTask = {
        ...secondaryScheduledTask,
        name: `${mutation} result`,
        enabled: false,
      };
      mockWorkspaceActions.updateScheduledTask.mockResolvedValue(updatedTask);
      mockWorkspaceActions.deleteScheduledTask.mockResolvedValue(undefined);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });

      act(() => root.render(scheduledTaskPanel()));
      await flush();
      act(() =>
        root.render(
          scheduledTaskPanel({ task: { prompt: `reload ${mutation}` } }),
        ),
      );
      await flush();
      expect(container.textContent).toContain('Loading…');

      if (mutation === 'save') {
        const edit = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Edit',
        );
        act(() => edit?.click());
        const save = Array.from(document.body.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Save',
        );
        await act(async () => {
          save?.click();
          await Promise.resolve();
        });
        expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenCalledWith(
          'cron-secondary',
          expect.objectContaining({ prompt: expect.any(String) }),
          'secondary-id',
          'active-session',
        );
      } else if (mutation === 'toggle') {
        const disable = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Disable',
        );
        await act(async () => {
          disable?.click();
          await Promise.resolve();
        });
      } else {
        const openDelete = Array.from(
          container.querySelectorAll('button'),
        ).find((button) => button.textContent?.trim() === 'Delete');
        act(() => openDelete?.click());
        const confirmDelete = Array.from(
          document.body.querySelectorAll('button'),
        )
          .filter((button) => button.textContent?.trim() === 'Delete')
          .at(-1);
        await act(async () => {
          confirmDelete?.click();
          await Promise.resolve();
        });
      }

      await act(async () => {
        resolveReload?.([secondaryScheduledTask]);
        await Promise.resolve();
        await Promise.resolve();
      });

      await vi.waitFor(() => {
        expect(container.textContent).not.toContain('Loading…');
      });
      if (mutation === 'delete') {
        expect(container.textContent).toContain('has been deleted');
      } else {
        expect(container.textContent).toContain(`${mutation} result`);
      }
    },
  );

  // 【補足】タスクのスコープが変わったら保留中の変更を破棄すること。
  it('discards a pending mutation when the task scope changes', async () => {
    const replacementTask: DaemonScheduledTask = {
      ...secondaryScheduledTask,
      id: 'cron-replacement',
      name: 'Replacement task',
      prompt: 'replacement only',
    };
    let resolveStaleMutation: ((task: DaemonScheduledTask) => void) | undefined;
    mockWorkspaceActions.listScheduledTasks
      .mockResolvedValueOnce([secondaryScheduledTask])
      .mockResolvedValueOnce([replacementTask]);
    mockWorkspaceActions.updateScheduledTask.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStaleMutation = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(scheduledTaskPanel()));
    await flush();
    const disable = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Disable',
    );
    act(() => disable?.click());
    await flush();

    act(() =>
      root.render(
        scheduledTaskPanel({
          task: {
            id: replacementTask.id,
            title: replacementTask.name ?? replacementTask.prompt,
            prompt: replacementTask.prompt,
          },
        }),
      ),
    );
    await flush();
    expect(container.textContent).toContain('Replacement task');

    await act(async () => {
      resolveStaleMutation?.({
        ...secondaryScheduledTask,
        name: 'Stale mutation result',
        enabled: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Stale mutation result');
    expect(container.textContent).toContain('Replacement task');

    mockWorkspaceActions.updateScheduledTask.mockResolvedValueOnce({
      ...replacementTask,
      enabled: false,
    });
    const replacementDisable = Array.from(
      container.querySelectorAll('button'),
    ).find((button) => button.textContent?.trim() === 'Disable');
    await act(async () => {
      replacementDisable?.click();
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.updateScheduledTask).toHaveBeenLastCalledWith(
      'cron-replacement',
      { enabled: false },
      'secondary-id',
      'active-session',
    );
  });

  // 【補足】所有 durable タスクの更新を、追加のサーバー要求なしで表示に反映すること。
  it('reflects an owned durable update without another server request', async () => {
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);
    const liveTask = {
      ...secondaryScheduledTask,
      enabled: false,
      prompt: 'Edited through the environment',
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(scheduledTaskPanel()));
    await flush();
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Disable',
      ),
    ).toBe(true);

    act(() =>
      root.render(
        scheduledTaskPanel({
          liveDurableScheduledTasks: [
            {
              scope: 'durable',
              id: liveTask.id,
              title: liveTask.name ?? liveTask.prompt,
              prompt: liveTask.prompt,
              cronExpr: liveTask.cron,
              recurring: liveTask.recurring,
              enabled: liveTask.enabled,
              createdAt: liveTask.createdAt,
              lastFiredAt: liveTask.lastFiredAt,
              nextRunAt: liveTask.nextRunAt,
              gate: null,
              workspaceId: 'secondary-id',
              task: liveTask,
            },
          ],
          sourceSessionId: 'active-session',
          liveSessionScheduledTasksOwnerSessionId: 'active-session',
        }),
      ),
    );
    await flush();

    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Enable',
      ),
    ).toBe(true);
    expect(container.textContent).toContain('Edited through the environment');
    expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalledOnce();
  });

  // 【補足】所有者スコープで確認された削除によって、詳細の操作を無効化すること。
  it('uses a confirmed owner-scoped deletion to retire detail actions', async () => {
    mockWorkspaceActions.listScheduledTasks.mockResolvedValue([
      secondaryScheduledTask,
    ]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => root.render(scheduledTaskPanel()));
    await flush();
    act(() =>
      root.render(
        scheduledTaskPanel({
          confirmedDeletedDurableTaskKeys: new Set([
            JSON.stringify(['secondary-id', 'cron-secondary']),
          ]),
          sourceSessionId: 'active-session',
          liveSessionScheduledTasksOwnerSessionId: 'active-session',
        }),
      ),
    );
    await flush();

    expect(container.textContent).toContain('has been deleted');
    const edit = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Edit',
    );
    const toggle = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Enable',
    );
    const remove = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Delete',
    );
    expect(edit?.disabled).toBe(true);
    expect(toggle?.disabled).toBe(true);
    expect(remove?.disabled).toBe(true);
    expect(mockWorkspaceActions.listScheduledTasks).toHaveBeenCalledOnce();
  });

  // 【補足】セッションタスク停止の確認後、フォーカスが詳細表示に戻ること（アクセシビリティ）。
  it('restores focus to the detail after confirming a session stop', async () => {
    const onCancelSessionScheduledTask = vi.fn().mockResolvedValue(true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        scheduledTaskPanel({
          task: { durable: false },
          liveSessionScheduledTasks: new Map([
            [
              scheduledTaskRuntimeKey({
                id: 'cron-secondary',
                scope: 'session',
                source: 'cron',
              }),
              {
                id: 'cron-secondary',
                source: 'cron',
                cronExpr: '0 9 * * *',
                prompt: 'secondary only',
                recurring: true,
                createdAt: 1_700_000_000_000,
                expiresAt: null,
                lastFiredAt: null,
                nextRunAt: null,
                enabled: true,
              },
            ],
          ]),
          liveSessionScheduledTasksOwnerSessionId: 'session-1',
          hasLiveSessionScheduledSnapshot: true,
          onCancelSessionScheduledTask,
          sourceSessionId: 'session-1',
        }),
      ),
    );
    await flush();
    const stop = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Stop task',
    );
    expect(stop).toBeDefined();
    await act(async () => {
      stop?.focus();
      stop?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onCancelSessionScheduledTask).toHaveBeenCalledWith(
      'cron-secondary',
      'cron',
    );
    expect(container.textContent).not.toContain('Stop task');
    const detail = container.querySelector(
      '[role="group"][aria-label="Scheduled tasks"]',
    );
    expect(detail).not.toBeNull();
    expect(document.activeElement).toBe(detail);
  });

  // 【補足】cron タスクと wakeup タスクが同じ ID を共有する場合、wakeup 側を停止すること。
  it('stops the wakeup task when cron and wakeup share an id', async () => {
    const onCancelSessionScheduledTask = vi.fn().mockResolvedValue(true);
    const onSessionScheduledTaskStopped = vi.fn();
    const cronTask = {
      id: 'shared-scheduled-task',
      source: 'cron' as const,
      cronExpr: '0 9 * * *',
      prompt: 'Cron live prompt',
      recurring: true,
      createdAt: 1_000,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: null,
      enabled: true,
    };
    const wakeupTask = {
      ...cronTask,
      source: 'wakeup' as const,
      cronExpr: '@wakeup',
      prompt: 'Wakeup live prompt',
      recurring: false,
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        scheduledTaskPanel({
          task: {
            id: 'shared-scheduled-task',
            toolCallId: 'shared-wakeup-call',
            cron: '@wakeup',
            prompt: 'Wakeup historical prompt',
            recurring: false,
            durable: false,
          },
          liveSessionScheduledTasks: new Map([
            [
              scheduledTaskRuntimeKey({ ...cronTask, scope: 'session' }),
              cronTask,
            ],
            [
              scheduledTaskRuntimeKey({ ...wakeupTask, scope: 'session' }),
              wakeupTask,
            ],
          ]),
          liveSessionScheduledTasksOwnerSessionId: 'owner-session',
          hasLiveSessionScheduledSnapshot: true,
          onCancelSessionScheduledTask,
          onSessionScheduledTaskStopped,
          sourceSessionId: 'owner-session',
        }),
      ),
    );
    await flush();

    expect(container.textContent).toContain(
      'Active in this session. Stopping cancels future runs immediately.',
    );
    expect(container.textContent).toContain('Wakeup live prompt');
    expect(container.textContent).not.toContain('Cron live prompt');
    const stop = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Stop task',
    );
    expect(stop).toBeDefined();
    expect(stop?.disabled).toBe(false);

    await act(async () => {
      stop?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onCancelSessionScheduledTask).toHaveBeenCalledWith(
      'shared-scheduled-task',
      'wakeup',
    );
    expect(onSessionScheduledTaskStopped).toHaveBeenCalledWith(
      'shared-scheduled-task',
      'owner-session',
      'wakeup',
    );
    expect(container.textContent).toContain(
      'This session-scoped scheduled task is no longer active.',
    );
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Stop task',
      ),
    ).toBeUndefined();
  });
});

// 【補足】空ページのアクションと「Add panel」メニューの検証。右パネル項目（items）の許可リストでの絞り込み、
// サイドタスクの作成・再開・アーカイブ、Files ペイン、レビュー、変更概要（change overview）の入口と表示条件を確認する。
describe('ArtifactPanel add menu', () => {
  // 【補足】ターミナルを開くとき、UI イベントオブジェクトをターミナル ID として渡さないこと（onClick にハンドラを直接渡すことで起きる典型的なバグの防止）。
  it('opens terminals without forwarding UI events as terminal ids', () => {
    const onOpenTerminal = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderPanel = (withTab: boolean) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={
            withTab
              ? [{ id: 'terminal-one', kind: 'terminal', title: 'Terminal' }]
              : []
          }
          activeTabId={withTab ? 'terminal-one' : null}
          reviewChanges={[]}
          selectedReviewPath={null}
          onOpenTerminal={onOpenTerminal}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );

    act(() => root.render(renderPanel(false)));
    const emptyAction = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Terminal'));
    act(() => emptyAction?.click());
    expect(onOpenTerminal).toHaveBeenLastCalledWith();

    act(() => root.render(renderPanel(true)));
    openAddMenu(container);
    const menuAction = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Terminal');
    act(() => menuAction?.click());
    expect(onOpenTerminal).toHaveBeenLastCalledWith();
    expect(onOpenTerminal).toHaveBeenCalledTimes(2);
  });

  // 【補足】空ページでは無効なレビュー操作を表示したまま、追加ボタンは隠すこと。
  it('keeps the disabled review action on the empty page and hides the add button', () => {
    const onClose = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[]}
            activeTabId={null}
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });

    const review = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Changes'));
    expect(review?.disabled).toBe(true);
    expect(review?.textContent).toContain('View recent file changes');
    expect(container.textContent).not.toContain('⌘');
    expect(
      container.querySelector('button[aria-label="Add panel"]'),
    ).toBeNull();

    const panelToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    );
    expect(panelToggle).not.toBeNull();
    act(() => panelToggle?.click());
    expect(onClose).toHaveBeenCalledOnce();
  });

  // 【補足】空ページのアクションが右パネル項目の設定で絞り込まれること。
  it('filters empty-page actions through right-panel items', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[]}
            activeTabId={null}
            reviewChanges={[]}
            selectedReviewPath={null}
            items={['sideTask']}
            sideTaskAvailable
            onCreateSideTask={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const emptyText = container.querySelector(
      '[data-testid="right-panel-empty-actions"]',
    )?.textContent;
    expect(emptyText).toContain('Side task');
    expect(emptyText).not.toContain('Review');
    expect(
      container.querySelector('button[aria-label="Add panel"]'),
    ).toBeNull();
  });

  // 【補足】既存サイドタスクを開くことと新規作成の両方ができること。
  it('supports opening an existing side task or creating one', () => {
    const onCreateSideTask = vi.fn();
    const onOpenSideTask = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[]}
            activeTabId={null}
            reviewChanges={[]}
            selectedReviewPath={null}
            sideTaskAvailable
            sideTasks={[
              {
                sessionId: 'side-1',
                title: 'Investigate flaky tests',
                workspaceCwd: '/work/project',
              },
            ]}
            onCreateSideTask={onCreateSideTask}
            onOpenSideTask={onOpenSideTask}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const sideTask = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Side task'));
    act(() => {
      sideTask?.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true, cancelable: true }),
      );
    });

    const existing = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((button) => button.textContent === 'Investigate flaky tests');
    const create = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((button) => button.textContent === 'New');
    expect(existing).not.toBeUndefined();
    expect(create).not.toBeUndefined();

    act(() => existing?.click());
    expect(onOpenSideTask).toHaveBeenCalledWith({
      sessionId: 'side-1',
      title: 'Investigate flaky tests',
      workspaceCwd: '/work/project',
    });

    act(() => {
      sideTask?.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true, cancelable: true }),
      );
    });
    const reopenedCreate = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((button) => button.textContent === 'New');
    act(() => reopenedCreate?.click());
    expect(onCreateSideTask).toHaveBeenCalledOnce();
  });

  // 【補足】完了したサイドタスクに、元に戻せるアーカイブ操作を提供すること。
  it('offers reversible archive actions for completed side tasks', () => {
    const onArchiveSideTasks = vi.fn();
    const onUnarchiveSideTasks = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[]}
            activeTabId={null}
            reviewChanges={[]}
            selectedReviewPath={null}
            sideTaskAvailable
            sideTasks={[
              {
                sessionId: 'side-complete',
                title: 'Completed research',
                archivable: true,
              },
              {
                sessionId: 'side-running',
                title: 'Running research',
                archivable: false,
              },
            ]}
            archivedSideTasks={[
              {
                sessionId: 'side-archived',
                title: 'Archived research',
              },
            ]}
            onCreateSideTask={vi.fn()}
            onOpenSideTask={vi.fn()}
            onArchiveSideTasks={onArchiveSideTasks}
            onUnarchiveSideTasks={onUnarchiveSideTasks}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const openMenu = () => {
      const sideTask = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="right-panel-empty-actions"] button',
        ),
      ).find((button) => button.textContent?.includes('Side task'));
      act(() => {
        sideTask?.dispatchEvent(
          new MouseEvent('mouseover', { bubbles: true, cancelable: true }),
        );
      });
    };
    const openTaskActions = (title: string) => {
      const trigger = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent?.includes(title));
      act(() => trigger?.click());
    };

    openMenu();
    openTaskActions('Completed research');
    const archive = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Archive');
    act(() => archive?.click());
    expect(onArchiveSideTasks).toHaveBeenNthCalledWith(1, [
      expect.objectContaining({ sessionId: 'side-complete' }),
    ]);

    openMenu();
    const archiveCompleted = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Archive completed');
    act(() => archiveCompleted?.click());
    expect(onArchiveSideTasks).toHaveBeenNthCalledWith(
      2,
      expect.arrayContaining([
        expect.objectContaining({ sessionId: 'side-complete' }),
        expect.objectContaining({ sessionId: 'side-running' }),
      ]),
    );

    openMenu();
    openTaskActions('Archived (1)');
    const restore = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Archived research'));
    act(() => restore?.click());
    expect(onUnarchiveSideTasks).toHaveBeenCalledWith([
      expect.objectContaining({ sessionId: 'side-archived' }),
    ]);

    openMenu();
    openTaskActions('Running research');
    const disabledArchive = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find(
      (item) =>
        item.textContent === 'Archive' && item.hasAttribute('data-disabled'),
    );
    expect(disabledArchive?.getAttribute('title')).toBe(
      'Only completed side tasks can be archived.',
    );
  });

  // 【補足】長いアーカイブ一覧がスクロール可能なサブメニュー内に収まること。
  it('keeps long archived side-task lists within a scrollable submenu', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[]}
            activeTabId={null}
            reviewChanges={[]}
            selectedReviewPath={null}
            sideTaskAvailable
            archivedSideTasks={Array.from({ length: 40 }, (_, index) => ({
              sessionId: `side-archived-${index}`,
              title: `Archived research ${index}`,
            }))}
            onCreateSideTask={vi.fn()}
            onOpenSideTask={vi.fn()}
            onUnarchiveSideTasks={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const sideTask = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Side task'));
    act(() => {
      sideTask?.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true, cancelable: true }),
      );
    });
    const archived = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Archived (40)'));
    act(() => archived?.click());

    const archivedMenu = Array.from(
      document.body.querySelectorAll<HTMLElement>(
        '[data-slot="dropdown-menu-sub-content"]',
      ),
    ).find((menu) => menu.textContent?.includes('Archived research 39'));
    expect(archivedMenu).toBeDefined();
    expect(archivedMenu?.className).toContain(
      'max-h-(--radix-dropdown-menu-content-available-height)',
    );
    expect(archivedMenu?.className).toContain('overflow-y-auto');
  });

  // 【補足】モデル管理ポリシーと拒否時コールバックが SideTaskPanel に渡ること。
  it('forwards model management policy and the refusal callback to the side task panel', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const modelManagement = { allowAdd: false, allowDelete: false };
    const onSideTaskInitialPromptRefused = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'side-task:1',
                kind: 'side_task',
                title: 'Side task',
                parentSessionId: 'parent-session',
                workspaceCwd: '/work/project',
                sessionId: 'side-session-1',
              },
            ]}
            activeTabId="side-task:1"
            reviewChanges={[]}
            selectedReviewPath={null}
            sideTaskAvailable
            modelManagement={modelManagement}
            onSideTaskInitialPromptRefused={onSideTaskInitialPromptRefused}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(sideTaskPanelProps.current?.modelManagement).toEqual(
      modelManagement,
    );
    expect(sideTaskPanelProps.current?.onInitialPromptRefused).toBe(
      onSideTaskInitialPromptRefused,
    );
  });

  // 【補足】履歴が無いときは空ページから直接サイドタスクを作成すること。
  it('creates a side task directly from the empty page when there is no history', () => {
    const onCreateSideTask = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[]}
            activeTabId={null}
            reviewChanges={[]}
            selectedReviewPath={null}
            sideTaskAvailable
            onCreateSideTask={onCreateSideTask}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const sideTask = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Side task'));
    act(() => sideTask?.click());
    expect(onCreateSideTask).toHaveBeenCalledOnce();
  });

  // 【補足】履歴の読み込みが終わるまではサイドタスクを作成しないこと。
  it('does not create a side task before its history finishes loading', () => {
    const onCreateSideTask = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[]}
            activeTabId={null}
            reviewChanges={[]}
            selectedReviewPath={null}
            sideTaskAvailable
            sideTasksLoading
            onCreateSideTask={onCreateSideTask}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const sideTask = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Side task'));
    expect(sideTask?.disabled).toBe(true);
    act(() => sideTask?.click());
    expect(onCreateSideTask).not.toHaveBeenCalled();
  });

  // 【補足】オプトインの Files 操作が空ページと追加メニューの両方に出ること。
  it('exposes the opt-in files action on the empty page and add menu', () => {
    const onOpenFiles = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderPanel = (tabs: ArtifactPanelTab[]) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={tabs}
          activeTabId={tabs[0]?.id ?? null}
          reviewChanges={[]}
          selectedReviewPath={null}
          items={['files']}
          workspaceCwd="/primary"
          onOpenFiles={onOpenFiles}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    act(() => root.render(renderPanel([])));
    const action = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Browse workspace files'),
    );
    expect(action).toBeDefined();
    act(() => action?.click());
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
    act(() =>
      root.render(
        renderPanel([
          { id: 'terminal-one', kind: 'terminal', title: 'Terminal' },
        ]),
      ),
    );
    openAddMenu(container);
    const menuItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Files');
    expect(menuItem).toBeDefined();
    act(() => menuItem?.click());
    expect(onOpenFiles).toHaveBeenCalledTimes(2);
  });

  // 【補足】Files 項目がオプトインされていなければ両方の入口で隠すこと。
  it('hides Files in both entry points when the item is not opted in', () => {
    const onOpenFiles = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderPanel = (tabs: ArtifactPanelTab[]) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={tabs}
          activeTabId={tabs[0]?.id ?? null}
          reviewChanges={[]}
          selectedReviewPath={null}
          items={['review']}
          workspaceCwd="/primary"
          onOpenFiles={onOpenFiles}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    act(() => root.render(renderPanel([])));
    expect(container.textContent).not.toContain('Browse workspace files');
    act(() =>
      root.render(
        renderPanel([
          { id: 'terminal:test', kind: 'terminal', title: 'Terminal' },
        ]),
      ),
    );
    openAddMenu(container);
    expect(
      Array.from(document.body.querySelectorAll('[role="menuitem"]')).some(
        (item) => item.textContent === 'Files',
      ),
    ).toBe(false);
  });

  // 【補足】ファイルツリーの読み込み失敗 / ソース表示の初期化失敗を Files ペイン内に閉じ込め、回復操作を出すこと（パネル全体を壊さない）。
  it.each(['browser import', 'source initialization'] as const)(
    'contains a failed %s inside the files pane and offers recovery',
    async (failure) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      if (failure === 'browser import') {
        fileBrowserProps.loadError = new Error('File tree chunk unavailable');
      } else {
        fileBrowserProps.previewPath = 'app.ts';
        fileBrowserProps.sourceError = new Error('File renderer unavailable');
        mockWorkspaceActions.stat.mockResolvedValue({
          type: 'file',
          sizeBytes: 16,
          modifiedMs: 1,
        });
        mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
          content: 'const value = 1;',
          truncated: false,
        });
      }
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <ArtifactPanel
              artifacts={[]}
              tabs={[
                {
                  id: 'files:primary',
                  kind: 'files',
                  title: 'Files',
                  workspaceCwd: '/primary',
                  workspaceId: 'primary-id',
                },
              ]}
              activeTabId="files:primary"
              reviewChanges={[]}
              selectedReviewPath={null}
              workspaceCwd="/primary"
              onSelectTab={() => {}}
              onCloseTab={() => {}}
              onOpenFilePreview={() => {}}
              onClose={() => {}}
            />
          </I18nProvider>,
        ),
      );
      await vi.waitFor(() =>
        expect(container.querySelector('[role="alert"]')).not.toBeNull(),
      );
      expect(
        container.querySelector('aside[aria-label="Right panel"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('button[aria-label="Close Files"]'),
      ).not.toBeNull();
      const browser = container.querySelector(
        '[data-testid="workspace-file-browser"]',
      );
      if (failure === 'browser import') {
        expect(container.textContent).toContain('Reload page');
        expect(container.textContent).not.toContain('Try again');
        expect(fileBrowserProps.loadAttempts).toBeGreaterThan(0);
        return;
      }
      fileBrowserProps.loadError = undefined;
      fileBrowserProps.sourceError = undefined;
      const retry = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Try again',
      )!;
      await act(async () => retry.click());
      await vi.waitFor(() =>
        expect(container.querySelector('[role="alert"]')).toBeNull(),
      );
      expect(
        container.querySelector('[data-testid="workspace-file-browser"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="recovered-file-source"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="workspace-file-browser"]'),
      ).toBe(browser);
    },
  );

  // 【補足】埋め込み表示やメモリ上だけのトークンでは、import 失敗時にホストを再読み込みしないこと（再読み込みで状態やトークンが失われるため）。
  it.each(['embedded', 'memory-token'] as const)(
    'does not reload the host for an import failure (%s)',
    async (mode) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      reloadPolicy.standalone = mode !== 'embedded';
      reloadPolicy.token = 'test-memory-only';
      reloadPolicy.survives = false;
      fileBrowserProps.loadError = new Error('Chunk unavailable');
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <ArtifactPanel
              artifacts={[]}
              tabs={[
                {
                  id: 'files:primary',
                  kind: 'files',
                  title: 'Files',
                  workspaceCwd: '/primary',
                  workspaceId: 'primary-id',
                },
              ]}
              activeTabId="files:primary"
              reviewChanges={[]}
              selectedReviewPath={null}
              workspaceCwd="/primary"
              onSelectTab={() => {}}
              onCloseTab={() => {}}
              onOpenFilePreview={() => {}}
              onClose={() => {}}
            />
          </I18nProvider>,
        ),
      );
      await vi.waitFor(() =>
        expect(container.querySelector('[role="alert"]')).not.toBeNull(),
      );
      expect(container.textContent).toContain(
        'Reloading could lose your connection',
      );
      expect(container.textContent).not.toContain('Reload page');
      expect(container.textContent).not.toContain('Try again');
    },
  );

  // 【補足】大きすぎるソースファイルは中身のバイトを読む前に拒否すること。
  it('refuses oversized source files before reading any content bytes', async () => {
    fileBrowserProps.previewPath = 'huge.log';
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: 90 * 1024 * 1024,
      modifiedMs: 1,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'files:primary',
                kind: 'files',
                title: 'Files',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="files:primary"
            reviewChanges={[]}
            selectedReviewPath={null}
            workspaceCwd="/primary"
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    await vi.waitFor(() =>
      expect(container.textContent).toContain('4 MiB source preview limit'),
    );
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.readFileBytes).not.toHaveBeenCalled();
  });

  // 【補足】Files ペインはタブ切り替え後も保持し、非表示中に所有ワークスペースが消えたら無効化すること。
  it('retains files panes across tab switches and revokes a hidden workspace owner', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const files: ArtifactPanelTab = {
      id: 'files:secondary',
      kind: 'files',
      title: 'Files',
      workspaceCwd: '/secondary',
      workspaceId: 'secondary-id',
    };
    const terminal: ArtifactPanelTab = {
      id: 'terminal',
      kind: 'terminal',
      title: 'Terminal',
    };
    const renderPanel = (activeTabId: string, tabs = [files, terminal]) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={tabs}
          activeTabId={activeTabId}
          reviewChanges={[]}
          selectedReviewPath={null}
          workspaceCwd="/primary"
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    await act(async () => root.render(renderPanel(files.id)));
    const browser = container.querySelector(
      '[data-testid="workspace-file-browser"]',
    );
    expect(browser).not.toBeNull();
    expect(browser?.getAttribute('data-cwd')).toBe('/secondary');
    act(() => root.render(renderPanel(terminal.id)));
    expect(
      container.querySelector('[data-testid="workspace-file-browser"]'),
    ).toBe(browser);
    expect(browser?.closest('[hidden]')).not.toBeNull();
    act(() => root.render(renderPanel(files.id)));
    expect(
      container.querySelector('[data-testid="workspace-file-browser"]'),
    ).toBe(browser);
    expect(browser?.closest('[hidden]')).toBeNull();
    act(() => root.render(renderPanel(terminal.id)));
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: mockWorkspace.capabilities.workspaces.map((owner) =>
        owner.id === 'secondary-id' ? { ...owner, trusted: false } : owner,
      ),
    };
    act(() => root.render(renderPanel(terminal.id)));
    expect(
      container.querySelector('[data-testid="workspace-file-browser"]'),
    ).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'removed',
    );
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: mockWorkspace.capabilities.workspaces.map((owner) =>
        owner.id === 'secondary-id' ? { ...owner, trusted: true } : owner,
      ),
    };
    await act(async () => root.render(renderPanel(files.id)));
    expect(
      container.querySelector('[data-testid="workspace-file-browser"]'),
    ).not.toBeNull();
    const restored = container.querySelector(
      '[data-testid="workspace-file-browser"]',
    );
    expect(restored).not.toBe(browser);
    expect(restored?.getAttribute('data-cwd')).toBe('/secondary');
    act(() => root.render(renderPanel(terminal.id, [terminal])));
    expect(
      container.querySelector('[data-testid="workspace-file-browser"]'),
    ).toBeNull();
  });

  // 【補足】永続化された所有者情報が古い（無い / 旧 ID）場合でも Files を開き直せること。
  it.each([undefined, 'old-owner'])(
    'allows reopening files when a persisted owner is stale (%s)',
    async (workspaceId) => {
      const onOpenFiles = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <ArtifactPanel
              artifacts={[]}
              tabs={[
                {
                  id: 'files:old',
                  kind: 'files',
                  title: 'Files',
                  workspaceCwd: '/primary',
                  workspaceId,
                },
              ]}
              activeTabId="files:old"
              workspaceCwd="/primary"
              reviewChanges={[]}
              selectedReviewPath={null}
              items={['files']}
              onOpenFiles={onOpenFiles}
              onSelectTab={() => {}}
              onCloseTab={() => {}}
              onOpenFilePreview={() => {}}
              onClose={() => {}}
            />
          </I18nProvider>,
        ),
      );
      expect(
        container.querySelector('[data-testid="workspace-file-browser"]'),
      ).toBeNull();
      openAddMenu(container);
      const item = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent === 'Files');
      expect(item).toBeDefined();
      act(() => item?.click());
      expect(onOpenFiles).toHaveBeenCalledOnce();
      expect(mockSecondaryWorkspaceActions.dirList).not.toHaveBeenCalled();
    },
  );

  // 【補足】ファイル参照（チャットへの参照追加）はアクティブなワークスペースに対してだけ提供すること。
  it.each(['/primary', '/secondary'])(
    'only exposes file references for the active workspace (%s)',
    async (workspaceCwd) => {
      const onReferenceFile = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      fileBrowserProps.current = undefined;
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <ArtifactPanel
              artifacts={[]}
              tabs={[
                {
                  id: 'files:secondary',
                  kind: 'files',
                  title: 'Files',
                  workspaceCwd: '/secondary',
                  workspaceId: 'secondary-id',
                },
              ]}
              activeTabId="files:secondary"
              workspaceCwd={workspaceCwd}
              reviewChanges={[]}
              selectedReviewPath={null}
              items={['files']}
              onReferenceFile={onReferenceFile}
              onSelectTab={() => {}}
              onCloseTab={() => {}}
              onOpenFilePreview={() => {}}
              onClose={() => {}}
            />
          </I18nProvider>,
        ),
      );
      expect(fileBrowserProps.current).toBeDefined();
      if (workspaceCwd === '/secondary') {
        fileBrowserProps.current?.onReferenceFile?.('src/app.ts');
        expect(onReferenceFile).toHaveBeenCalledWith('src/app.ts');
      } else {
        expect(fileBrowserProps.current?.onReferenceFile).toBeUndefined();
      }
    },
  );

  // 【補足】復元された Files タブのワークスペース ID が異なる場合、ツリーをマウントする前に拒否すること。
  it('rejects a restored files tab with a different workspace ID before mounting the tree', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'files:old-owner',
                kind: 'files',
                title: 'Files',
                workspaceCwd: '/primary',
                workspaceId: 'old-owner',
              },
            ]}
            activeTabId="files:old-owner"
            reviewChanges={[]}
            selectedReviewPath={null}
            items={['files']}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'removed',
    );
    expect(mockSecondaryWorkspaceActions.dirList).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="workspace-file-browser"]'),
    ).toBeNull();
  });

  // 【補足】空ページから最新のレビューを開くこと。
  it('opens the latest review from the empty page', () => {
    const onOpenLatestReview = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[]}
            activeTabId={null}
            reviewChanges={[]}
            selectedReviewPath={null}
            latestReviewAvailable
            onOpenLatestReview={onOpenLatestReview}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const review = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Changes'));
    expect(review?.disabled).toBe(false);
    act(() => review?.click());
    expect(onOpenLatestReview).toHaveBeenCalledOnce();
  });

  // 【補足】レビュータブが既に開いていれば追加メニューから隠すこと。
  it('hides review from the add menu when a review tab is already open', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Review',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="review"
            reviewChanges={[]}
            selectedReviewPath={null}
            latestReviewAvailable
            sideTaskAvailable
            onOpenLatestReview={vi.fn()}
            onCreateSideTask={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    openAddMenu(container);
    const menuText = document.body.querySelector('[role="menu"]')?.textContent;
    expect(menuText).not.toContain('Review');
    expect(menuText).toContain('New side task');
  });

  // 【補足】空でないパネルの追加メニューにレビューとサイドタスクが出ること。
  it('shows review and side-task actions in the add menu for a non-empty panel', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'artifact',
                kind: 'artifact',
                title: 'Report',
                artifactId: 'report',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="artifact"
            reviewChanges={[]}
            selectedReviewPath={null}
            latestReviewAvailable
            sideTaskAvailable
            sideTasks={[
              {
                sessionId: 'side-1',
                title: 'Existing side task',
                workspaceCwd: '/work/project',
              },
            ]}
            onOpenLatestReview={vi.fn()}
            onCreateSideTask={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    openAddMenu(container);
    const menuText = document.body.querySelector('[role="menu"]')?.textContent;
    expect(menuText).toContain('Changes');
    expect(menuText).toContain('New side task');
    expect(menuText).not.toContain('Existing side task');
  });

  // 【補足】追加メニューから変更概要を開くこと。
  it('opens the change overview from the add menu', () => {
    const onOpenChangeOverview = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'artifact',
                kind: 'artifact',
                title: 'Report',
                artifactId: 'report',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="artifact"
            reviewChanges={[]}
            selectedReviewPath={null}
            changeOverviewAvailable
            onOpenChangeOverview={onOpenChangeOverview}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    openAddMenu(container);
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Change overview'));
    expect(item).toBeDefined();
    act(() => item?.click());
    expect(onOpenChangeOverview).toHaveBeenCalledOnce();
  });

  // 【補足】変更概要が利用不可ならメニューから隠すこと。
  it('hides the change overview from the add menu when unavailable', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'artifact',
                kind: 'artifact',
                title: 'Report',
                artifactId: 'report',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="artifact"
            reviewChanges={[]}
            selectedReviewPath={null}
            changeOverviewAvailable={false}
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    openAddMenu(container);
    const menuText = document.body.querySelector('[role="menu"]')?.textContent;
    expect(menuText).not.toContain('Change overview');
  });

  // 【補足】タブが無いときは空状態のアクションとして変更概要を出すこと。
  it('offers the change overview as an empty-state action when no tab is open', () => {
    const onOpenChangeOverview = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[]}
            activeTabId={null}
            reviewChanges={[]}
            selectedReviewPath={null}
            changeOverviewAvailable
            onOpenChangeOverview={onOpenChangeOverview}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const action = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ).find((button) => button.textContent?.includes('Change overview'));
    expect(action).toBeDefined();
    act(() => action?.click());
    expect(onOpenChangeOverview).toHaveBeenCalledOnce();
  });

  // 【補足】items の許可リストに無ければ変更概要の入口を隠すこと。
  it('respects the items allowlist and hides the change overview entry', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'artifact',
                kind: 'artifact',
                title: 'Report',
                artifactId: 'report',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="artifact"
            reviewChanges={[]}
            selectedReviewPath={null}
            items={['review']}
            changeOverviewAvailable
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    openAddMenu(container);
    const menuText = document.body.querySelector('[role="menu"]')?.textContent;
    expect(menuText).not.toContain('Change overview');
  });

  // 【補足】変更概要は単一タブ（singleton）なので、既に開いていれば入口を隠すこと。
  it('hides the change overview entry once its singleton tab is already open', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'artifact',
                kind: 'artifact',
                title: 'Report',
                artifactId: 'report',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
              {
                id: 'change_overview',
                kind: 'change_overview',
                title: 'Change overview',
                workspaceCwd: '/primary',
                sessionId: 's1',
              },
            ]}
            activeTabId="artifact"
            reviewChanges={[]}
            selectedReviewPath={null}
            changeOverviewAvailable
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    openAddMenu(container);
    const menuText = document.body.querySelector('[role="menu"]')?.textContent;
    expect(menuText).not.toContain('Change overview');
  });

  // 【補足】change_overview タブで変更概要パネルを描画し、useChangeOverview に (cwd, sessionId) を渡すこと。
  it('renders the change overview panel for a change_overview tab and wires the hook', () => {
    changeOverviewHook.args = undefined;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'change_overview',
                kind: 'change_overview',
                title: 'Change overview',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
                sessionId: 's1',
              },
            ]}
            activeTabId="change_overview"
            reviewChanges={[]}
            selectedReviewPath={null}
            changeOverviewAvailable
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(changeOverviewHook.args).toEqual(['/primary', 's1']);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    // The panel body renders (the mocked hook yields an empty scope), not a
    // blank slot — replacing the render branch with a <div/> fails this.
    //
    // 日本語
    // パネル本体が描画される（モックのフックは空のスコープを返す）ことを確認する。空の枠ではない —
    // 描画分岐を <div/> に置き換えるとこの検証が失敗する。
    expect(container.textContent).toContain('No changes in this scope');
  });

  // 【補足】変更概要のワークスペースが既に無い場合、「見つからない」状態を出すこと。
  it('shows the workspace-not-found state when the change_overview workspace is gone', () => {
    changeOverviewHook.args = undefined;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'change_overview',
                kind: 'change_overview',
                title: 'Change overview',
                workspaceCwd: '/removed',
                workspaceId: 'removed-id',
                sessionId: 's1',
              },
            ]}
            activeTabId="change_overview"
            reviewChanges={[]}
            selectedReviewPath={null}
            changeOverviewAvailable
            onOpenChangeOverview={vi.fn()}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    // The accurate not-found guard fires instead of an endless retry, and the
    // hook never runs for a workspace the daemon no longer advertises.
    //
    // 日本語
    // 無限の再試行ではなく正確な「見つからない」ガードが働き、daemon がもう広告していない
    // ワークスペースに対してはフックが一度も実行されない。
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(changeOverviewHook.args).toBeUndefined();
  });
});

// 【補足】レビュー（ツールが記録した差分）の表示とダウンロードの検証。ファイルアクセス無しでの差分表示、
// ダウンロード失敗時のトースト通知、並行ダウンロード、アンマウント時の中断を確認する。
describe('ArtifactPanel review downloads', () => {
  // 【補足】スタンドアロン・未登録ディレクトリ・古い ID・未信頼ワークスペースのいずれでも、ファイルを読まずに記録済み差分を表示すること。
  it.each([
    { name: 'standalone', workspaceCwd: undefined, workspaceId: undefined },
    {
      name: 'unregistered conversation directory',
      workspaceCwd: '/private-conversation',
      workspaceId: undefined,
    },
    {
      name: 'stale workspace identity',
      workspaceCwd: '/primary',
      workspaceId: 'removed-id',
    },
    {
      name: 'untrusted workspace',
      workspaceCwd: '/primary',
      workspaceId: 'primary-id',
    },
  ])(
    'shows recorded diffs without file access for $name',
    async ({ name, workspaceCwd, workspaceId }) => {
      if (name === 'untrusted workspace') {
        mockWorkspace.capabilities.workspaces[0].trusted = false;
      }
      const changes = [
        {
          path: 'preview.html',
          status: 'created' as const,
          toolCallId: 'write-preview',
          isArtifact: false,
          diffs: [
            {
              oldText: '',
              newText: '<h1>Standalone change</h1>',
              fullContent: true,
            },
          ],
        },
      ];
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const onOpenFilePreview = vi.fn();
      const renderPanel = () => (
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Review',
                changes: name === 'standalone' ? undefined : changes,
                workspaceCwd,
                workspaceId,
              },
            ]}
            activeTabId="review"
            workspaceCwd="/primary"
            reviewChanges={changes}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={onOpenFilePreview}
            onClose={() => {}}
          />
        </I18nProvider>
      );

      act(() => root.render(renderPanel()));
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-label="preview.html"]',
      );
      expect(toggle).not.toBeNull();
      await act(async () => toggle!.click());

      await vi.waitFor(() =>
        expect(container.querySelector('.cm-content')?.textContent).toContain(
          '<h1>Standalone change</h1>',
        ),
      );
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(
        container.querySelector('button[title="Preview preview.html"]'),
      ).toBeNull();
      expect(
        container.querySelector('button[title="Download preview.html"]'),
      ).toBeNull();
      expect(onOpenFilePreview).not.toHaveBeenCalled();
      expect(mockWorkspace.client.workspaceByCwd).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.readFileBytes).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();

      changes[0].diffs = [];
      act(() => root.render(renderPanel()));
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'This workspace may have been removed or the link is no longer valid.',
      );
    },
  );

  // 【補足】保存された unified patch をファイル本文全体なしで表示すること。
  it('renders a saved unified patch without full file bodies', () => {
    const fileDiff =
      '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new';
    const changes = [
      {
        path: 'src/app.ts',
        status: 'modified' as const,
        toolCallId: 'tool-app',
        isArtifact: false,
        diffs: [{ oldText: '', newText: '', fileDiff }],
      },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Review',
                changes,
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="review"
            reviewChanges={changes}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="src/app.ts"]')
        ?.click();
    });

    expect(container.textContent).toContain('old');
    expect(container.textContent).toContain('new');
    expect(container.textContent).not.toContain('No diff available.');
  });

  // 【補足】要求された操作を表示し、ダウンロード失敗をトーストで通知すること。
  it('shows the requested actions and reports download failures through toast', async () => {
    const changes = ['report.html', 'notes.md', 'image.png'].map((path) => ({
      path,
      status: 'modified' as const,
      toolCallId: `tool-${path}`,
      isArtifact: false,
      diffs: [],
    }));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const onError = vi.fn();
    let rejectStat: ((error: Error) => void) | undefined;
    mockWorkspaceActions.stat.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectStat = reject;
      }),
    );

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Review',
                changes,
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="review"
            reviewChanges={changes}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onError={onError}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const actionLabels = Array.from(container.querySelectorAll('button')).map(
      (button) => button.textContent?.trim(),
    );
    expect(actionLabels.filter((label) => label === 'Preview')).toHaveLength(3);
    expect(actionLabels.filter((label) => label === 'Download')).toHaveLength(
      2,
    );

    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    act(() => download?.click());
    expect(download?.disabled).toBe(true);
    expect(download?.textContent).toContain('Downloading');
    act(() => download?.click());
    expect(mockWorkspaceActions.stat).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectStat?.(new Error('read denied'));
      await Promise.resolve();
    });
    expect(download?.disabled).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Download failed: read denied' }),
      'Download failed: read denied',
    );
  });

  // 【補足】あるファイルをダウンロード中でも、他の行はダウンロード可能なままであること。
  it('keeps other rows downloadable while one review file downloads', () => {
    const changes = ['a.html', 'b.md'].map((path) => ({
      path,
      status: 'modified' as const,
      toolCallId: `tool-${path}`,
      isArtifact: false,
      diffs: [],
    }));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    mockWorkspaceActions.stat.mockReturnValue(new Promise(() => {}));

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Review',
                changes,
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="review"
            reviewChanges={changes}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const downloads = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim() === 'Download',
    );
    expect(downloads).toHaveLength(2);

    act(() => downloads[0]?.click());
    expect(downloads[0]?.disabled).toBe(true);
    expect(downloads[0]?.textContent).toContain('Downloading');
    expect(downloads[1]?.disabled).toBe(false);
    expect(downloads[1]?.textContent?.trim()).toBe('Download');
  });

  // 【補足】ダウンロード途中でパネルがアンマウントされたら中断（abort）し、エラートーストは出さないこと。
  it('cancels the download and skips the error toast when the panel unmounts mid-download', async () => {
    const changes = [
      {
        path: 'report.html',
        status: 'modified' as const,
        toolCallId: 'tool-report',
        isArtifact: false,
        diffs: [],
      },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const onError = vi.fn();
    let resolveStat: ((value: unknown) => void) | undefined;
    mockWorkspaceActions.stat.mockReturnValue(
      new Promise((resolve) => {
        resolveStat = resolve;
      }),
    );

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'review',
                kind: 'review',
                title: 'Review',
                changes,
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
              },
            ]}
            activeTabId="review"
            reviewChanges={changes}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onError={onError}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    act(() => download?.click());
    expect(mockWorkspaceActions.stat).toHaveBeenCalledTimes(1);

    act(() => root.unmount());

    await act(async () => {
      resolveStat?.({ sizeBytes: 3, modifiedMs: 1 });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onError).not.toHaveBeenCalled();
  });
});

// 【補足】監視（monitor）タスクタブの検証。元ペインの sessionActions の使用、停止操作、停止後の再取得失敗、
// 停止応答のタブ間分離、停止エラーの保持を確認する。
describe('ArtifactPanel monitor tab', () => {
  // 【補足】監視操作にはタブに渡された元ペインの sessionActions を使うこと（他ペインのセッションを操作しない）。
  it('uses the source pane actions for monitor controls', async () => {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch pane logs',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      command: 'tail -f pane.log',
      eventCount: 1,
      droppedLines: 0,
    };
    const paneActions = {
      cancelTask: vi.fn().mockResolvedValue({ cancelled: true }),
      getTasks: vi.fn().mockResolvedValue({
        v: 1,
        sessionId: 'pane-session',
        now: 11,
        tasks: [{ ...task, status: 'cancelled' }],
      }),
    } as unknown as DaemonSessionActions;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(monitorPanel(task, paneActions));
    });
    const stopButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop',
    );
    await act(async () => {
      stopButton?.click();
      await Promise.resolve();
    });

    expect(paneActions.cancelTask).toHaveBeenCalledWith('monitor-1', 'monitor');
    expect(mockActions.cancelTask).not.toHaveBeenCalled();
  });

  // 【補足】監視スナップショットを専用タブに表示すること。
  it('shows the monitor snapshot in a dedicated right-panel tab', () => {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      pid: 42,
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 2,
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(monitorPanel(task));
    });

    expect(
      container.querySelector('svg.lucide-square-activity'),
    ).not.toBeNull();
    expect(container.textContent).toContain('watch server log');
    expect(
      container.querySelector('[data-status="running"]')?.textContent,
    ).toBe('Running');
    expect(container.textContent).toContain('PID');
    expect(container.textContent).toContain('42');
    expect(container.textContent).toContain('Events');
    expect(container.textContent).toContain('3');
    expect(container.textContent).toContain('Dropped');
    expect(container.textContent).toContain('2');
    expect(container.textContent).toContain('tail -f server.log');
  });

  // 【補足】実行中の監視を詳細タブから停止できること。
  it('stops a running monitor from its detail tab', async () => {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    mockActions.cancelTask.mockResolvedValue({ cancelled: true });
    mockActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [{ ...task }],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(monitorPanel(task));
    });

    const stopButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop',
    );
    expect(stopButton).toBeDefined();
    await act(async () => {
      stopButton?.click();
      await Promise.resolve();
    });

    expect(mockActions.cancelTask).toHaveBeenCalledWith('monitor-1', 'monitor');
    expect(container.textContent).toContain('Stopped');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent === 'Stop',
      ),
    ).toBe(false);

    act(() => {
      root.render(monitorPanel({ ...task }));
    });

    expect(container.textContent).toContain('Stopped');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent === 'Stop',
      ),
    ).toBe(false);
  });

  // 【補足】停止後の再取得が失敗しても停止済み表示のままであること。
  it('stays stopped when the post-cancel refresh fails', async () => {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    mockActions.cancelTask.mockResolvedValue({ cancelled: true });
    mockActions.getTasks.mockRejectedValue(new Error('refresh failed'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(monitorPanel(task));
    });
    const stopButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop',
    );
    await act(async () => {
      stopButton?.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Stopped');
    expect(container.textContent).not.toContain('Failed to cancel task');
  });

  // 【補足】実行中の停止応答は、その監視タブにだけ反映すること。
  it('keeps an in-flight stop response scoped to its monitor tab', async () => {
    const firstTask: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'first-monitor',
      description: 'watch first log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f first.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    const secondTask: DaemonSessionMonitorTaskStatus = {
      ...firstTask,
      id: 'monitor-2',
      label: 'second-monitor',
      description: 'watch second log',
      status: 'running',
      command: 'tail -f second.log',
    };
    let resolveCancel: ((value: { cancelled: boolean }) => void) | undefined;
    mockActions.cancelTask.mockReturnValue(
      new Promise((resolve) => {
        resolveCancel = resolve;
      }),
    );
    mockActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 6_000,
      tasks: [{ ...firstTask, status: 'cancelled' }],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderPanel = (activeTabId: string) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[
            {
              id: 'monitor:monitor-1',
              kind: 'monitor',
              title: firstTask.description,
              task: firstTask,
            },
            {
              id: 'monitor:monitor-2',
              kind: 'monitor',
              title: secondTask.description,
              task: secondTask,
            },
          ]}
          activeTabId={activeTabId}
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );

    act(() => {
      root.render(renderPanel('monitor:monitor-1'));
    });
    const stopButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop',
    );
    act(() => {
      stopButton?.click();
      root.render(renderPanel('monitor:monitor-2'));
    });
    const secondStopButton = Array.from(
      container.querySelectorAll('button'),
    ).find((button) => button.textContent === 'Stop');
    expect(secondStopButton).toBeDefined();
    expect(secondStopButton?.disabled).toBe(false);

    await act(async () => {
      resolveCancel?.({ cancelled: true });
      await Promise.resolve();
    });

    expect(container.textContent).toContain('watch second log');
    expect(container.textContent).toContain('tail -f second.log');
    expect(container.textContent).not.toContain('tail -f first.log');
    expect(
      container.querySelector('[data-status="running"]')?.textContent,
    ).toBe('Running');
  });

  // 【補足】停止エラーは実行中スナップショットの更新を受けても保持すること。
  it('keeps a stop error across running snapshot refreshes', async () => {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    mockActions.cancelTask.mockResolvedValue({ cancelled: false });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(monitorPanel(task));
    });
    const stopButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop',
    );
    await act(async () => {
      stopButton?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Task already stopped');

    act(() => {
      root.render(monitorPanel({ ...task, runtimeMs: 8_000 }));
    });

    expect(container.textContent).toContain('Task already stopped');
    expect(container.textContent).toContain('8s');
  });

  // 【補足】停止要求が例外を投げたらキャンセルエラーを表示すること。
  it('shows a cancel error when the stop request throws', async () => {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    mockActions.cancelTask.mockRejectedValue(new Error('network'));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(monitorPanel(task));
    });
    const stopButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop',
    );
    await act(async () => {
      stopButton?.click();
      await Promise.resolve();
    });

    expect(mockActions.cancelTask).toHaveBeenCalledWith('monitor-1', 'monitor');
    expect(container.textContent).toContain('Failed to cancel task');
    const stopButtonAfter = Array.from(
      container.querySelectorAll('button'),
    ).find((button) => button.textContent === 'Stop');
    expect(stopButtonAfter).toBeDefined();
    expect(stopButtonAfter?.disabled).toBe(false);
  });
});

// 【補足】シェルタスクタブの検証。
describe('ArtifactPanel shell tab', () => {
  // 【補足】シェルタスクの詳細を専用タブに表示すること。
  it('shows shell task details in a dedicated right-panel tab', () => {
    const task: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-1',
      label: 'Development server',
      description: 'Run the development server',
      status: 'failed',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'npm run dev',
      cwd: '/work/project',
      pid: 42,
      exitCode: 1,
      error: 'Command failed',
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    mockActions.getTaskRuntime.mockImplementation(() => new Promise(() => {}));

    act(() => {
      root.render(shellPanel(task));
    });

    expect(
      container.querySelector('svg.lucide-square-terminal'),
    ).not.toBeNull();
    expect(container.querySelector('[data-status="failed"]')?.textContent).toBe(
      'Failed',
    );
    expect(container.querySelector('pre')?.textContent).toBe('npm run dev');
    expect(container.textContent).toContain('npm run dev');
    expect(container.textContent).toContain('/work/project');
    expect(container.textContent).toContain('Exit code');
    expect(container.textContent).toContain('Command failed');
  });
});

// 【補足】全画面切り替えボタンと、daemon 接続状態（DaemonAvailability）に応じた再接続表示の検証。
describe('ArtifactPanel fullscreen toggle', () => {
  // 【補足】監視タブ 1 件のパネルを、全画面状態・表示形態（docked/drawer）・接続状態を指定して描画するヘルパー。
  function renderPanel(props: {
    fullscreen?: boolean;
    onToggleFullscreen?: () => void;
    variant?: 'docked' | 'drawer';
    availability?: DaemonAvailability;
  }) {
    const task: DaemonSessionMonitorTaskStatus = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch server log',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 5_000,
      command: 'tail -f server.log',
      eventCount: 3,
      lastEventTime: 5_000,
      droppedLines: 0,
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <DaemonAvailabilityContext.Provider value={props.availability}>
          <I18nProvider language="en">
            <ArtifactPanel
              artifacts={[]}
              tabs={[
                {
                  id: 'monitor:monitor-1',
                  kind: 'monitor',
                  title: task.description,
                  task,
                },
              ]}
              activeTabId="monitor:monitor-1"
              reviewChanges={[]}
              selectedReviewPath={null}
              onSelectTab={() => {}}
              onCloseTab={() => {}}
              onOpenFilePreview={() => {}}
              onClose={() => {}}
              fullscreen={props.fullscreen}
              variant={props.variant}
              onToggleFullscreen={props.onToggleFullscreen}
            />
          </I18nProvider>
        </DaemonAvailabilityContext.Provider>,
      );
    });
    return container;
  }

  // 【補足】docked/drawer いずれでも、接続不可・認証必要のときの再接続操作がパネル内に収まること。
  it.each([
    ['docked', 'unavailable'],
    ['drawer', 'unavailable'],
    ['docked', 'auth-required'],
    ['drawer', 'auth-required'],
  ] as const)(
    'keeps %s connection retry inside the panel when %s',
    async (variant, state) => {
      const native = vi.fn(async () => {
        if (state === 'unavailable') throw new TypeError('offline');
        return new Response(null, { status: 401 });
      });
      const availability = new DaemonAvailability(
        'https://panel.example',
        undefined,
        native,
      );
      try {
        await availability.check();
        const container = renderPanel({
          fullscreen: variant === 'docked',
          variant,
          availability,
        });
        const panel = container.querySelector('aside')!;
        const banner = panel.querySelector(
          '[data-testid="daemon-connection-banner"]',
        );
        expect(banner).not.toBeNull();
        expect(banner?.closest('[hidden], [aria-hidden="true"]')).toBeNull();
        native.mockImplementation(async (input?: unknown) =>
          Response.json(
            String(input).endsWith('/health')
              ? { status: 'ok' }
              : { features: [] },
          ),
        );
        const retry = Array.from(banner!.querySelectorAll('button')).find(
          (button) => button.textContent === 'Retry connection',
        )!;
        retry.focus();
        expect(document.activeElement).toBe(retry);
        await act(async () => retry.click());
        expect(availability.getSnapshot()).toBe('available');
        expect(
          panel.querySelector('[data-testid="daemon-connection-banner"]'),
        ).toBeNull();
      } finally {
        act(() => availability.dispose());
      }
    },
  );

  // 【補足】全画面トグルを表示し、クリックを通知すること。
  it('shows a fullscreen toggle and reports clicks', () => {
    const onToggleFullscreen = vi.fn();
    const container = renderPanel({ onToggleFullscreen });
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    expect(toggle?.querySelector('.lucide-expand')).not.toBeNull();
    act(() => {
      toggle?.click();
    });
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
  });

  // 【補足】全画面時はパネルを全幅表示にし、トグルの表示を切り替えること。
  it('marks the panel full-bleed and flips the toggle when fullscreen', () => {
    const container = renderPanel({
      fullscreen: true,
      onToggleFullscreen: () => {},
    });
    const aside = container.querySelector('aside');
    expect(aside?.className).toContain('panelFullscreen');
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Exit fullscreen"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');
    expect(toggle?.querySelector('.lucide-shrink')).not.toBeNull();
  });

  // 【補足】全画面に対応しない（onToggleFullscreen が無い）ならトグルを出さないこと。
  it('omits the toggle when fullscreen is unsupported', () => {
    const container = renderPanel({});
    expect(
      container.querySelector('button[aria-label="Fullscreen"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Exit fullscreen"]'),
    ).toBeNull();
  });
});

// 【補足】画像プレビュータブの検証。
describe('ArtifactPanel image preview tabs', () => {
  // 【補足】画像ごとに 1 タブを作り、アクティブな画像を表示すること。
  it('renders one preview tab per image and shows the active image', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'image:a',
                kind: 'image',
                title: 'Image Preview',
                src: 'data:image/png;base64,aWFh',
                alt: 'Uploaded image 1',
              },
              {
                id: 'image:b',
                kind: 'image',
                title: 'Image Preview',
                src: 'data:image/png;base64,iWJi',
              },
            ]}
            activeTabId="image:a"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );

    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
    const preview = container.querySelector(
      'img[class*="imagePreview"]',
    ) as HTMLImageElement;
    expect(preview).not.toBeNull();
    expect(preview.getAttribute('src')).toBe('data:image/png;base64,aWFh');
    expect(preview.getAttribute('alt')).toBe('Uploaded image 1');

    const download = container.querySelector(
      'a[class*="imageDownloadButton"]',
    ) as HTMLAnchorElement;
    expect(download).not.toBeNull();
    expect(download.getAttribute('href')).toBe('data:image/png;base64,aWFh');
    expect(download.getAttribute('download')).toBe('image.png');
  });
});

// 【補足】ワークスペース上の文書成果物（HTML/Markdown/テキスト等）のプレビュー検証。1 MiB を境にした
// 「大きい文書はソース表示を既定にする」ゲート、エクスポート文書プレビュー（外部レンダラーの取得と SRI 検証）、
// 読み込み範囲の上限、失敗時の表示などを確認する。
describe('ArtifactPanel workspace artifact previews', () => {
  // 【補足】1 MiB ちょうどの前後（-1/0/+1 バイト）で HTML/Markdown のプレビューとソース切り替えが正しく働くこと。
  // マルチバイト文字（'中' は UTF-8 で 3 バイト）で埋めて、文字数ではなくバイト数で判定していることも確かめる。
  it.each([
    ['html', 'en', -1, false],
    ['html', 'en', 0, false],
    ['html', 'en', 1, false],
    ['md', 'zh-CN', -1, false],
    ['md', 'zh-CN', 0, false],
    ['md', 'zh-CN', 1, false],
    ['html', 'en', 1, true],
    ['md', 'zh-CN', 1, true],
  ] as const)(
    'previews %s in %s at 1 MiB plus %i bytes (truncated: %s)',
    async (extension, language, extraBytes, truncated) => {
      const parseHtml = vi.spyOn(DOMParser.prototype, 'parseFromString');
      const heading =
        extension === 'html'
          ? '<h1>Large document</h1>\n'
          : '# Large document\n';
      const paddingBytes =
        1024 * 1024 + extraBytes - Buffer.byteLength(heading + '<!---->');
      const content =
        heading +
        '<!--' +
        '中'.repeat(Math.floor(paddingBytes / 3)) +
        ' '.repeat(paddingBytes % 3) +
        '-->';
      mockWorkspaceActions.stat.mockResolvedValue({
        type: 'file',
        sizeBytes: Buffer.byteLength(content),
        modifiedMs: 1,
      });
      mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
        content: truncated ? content.slice(0, 100) : content,
        encoding: 'utf-8',
        sizeBytes: Buffer.byteLength(content),
        truncated,
      });
      if (truncated) {
        vi.stubGlobal('Blob', NodeBlob);
        const bytes = Buffer.from(content);
        mockWorkspaceActions.readFileBytes.mockImplementation(
          async (_path, { offset, maxBytes }) => {
            const chunk = bytes.subarray(offset, offset + maxBytes);
            return {
              contentBase64: chunk.toString('base64'),
              offset,
              returnedBytes: chunk.length,
              sizeBytes: bytes.length,
            };
          },
        );
      }
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() =>
        root.render(
          artifactPanel(
            {
              id: 'large-document',
              kind: extension === 'html' ? 'html' : 'file',
              storage: 'workspace',
              source: 'tool',
              status: 'available',
              title: 'Large document',
              workspacePath: `large.${extension}`,
              retention: 'ephemeral',
              clientRetained: false,
              createdAt: '2026-09-16T00:00:00.000Z',
              updatedAt: '2026-09-16T00:00:00.000Z',
            },
            undefined,
            language,
          ),
        ),
      );
      await flush();
      if (truncated)
        expect(mockWorkspaceActions.readFileBytes).toHaveBeenCalledTimes(5);
      if (extraBytes <= 0) {
        expect(container.querySelector('.cm-editor')).toBeNull();
        expect(
          container.querySelector(extension === 'html' ? 'iframe' : 'h1'),
        ).not.toBeNull();
        return;
      }
      expect(container.querySelector('iframe, h1')).toBeNull();
      expect(parseHtml).not.toHaveBeenCalled();
      const editor = container.querySelector('.cm-editor')!;
      expect(EditorView.findFromDOM(editor)?.state.doc.toString()).toBe(
        content,
      );
      const toggle = Array.from(container.querySelectorAll('button')).find(
        (button) =>
          button.textContent ===
          (language === 'en' ? 'Render full preview' : '完整排版预览'),
      )!;
      expect(container.textContent).toContain(
        language === 'en'
          ? 'File is large. Source is shown by default.'
          : '文件过大，默认展示源码。',
      );
      expect(toggle).toBeTruthy();
      act(() => toggle.click());
      await flush();
      expect(
        container.querySelector(extension === 'html' ? 'iframe' : 'h1'),
      ).not.toBeNull();
      if (extension === 'md') {
        expect(container.querySelector('iframe')).toBeNull();
      }
      expect(container.querySelector('.cm-editor')).toBeNull();
      act(() => toggle.click());
      await flush();
      expect(
        EditorView.findFromDOM(
          container.querySelector('.cm-editor')!,
        )?.state.doc.toString(),
      ).toBe(content);
    },
  );

  // 【補足】上の境界マトリクスで張った DOMParser のスパイが解除されていること（afterEach の restoreAllMocks が効いている確認）。
  it('restores the DOMParser spy after the boundary matrix', () => {
    expect(vi.isMockFunction(DOMParser.prototype.parseFromString)).toBe(false);
  });

  // 【補足】エクスポートプレビューの読み込み中表示が言語設定（zh-CN）でローカライズされること。
  it('localizes the export preview loading placeholder', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.23.4');
    const base = 'https://unpkg.com/@qwen-code/qwen-code@0.23.4/';
    const integrity = `sha384-${'a'.repeat(64)}`;
    const content = `<script id="transcript-document" type="application/json">{}</script><script id="transcript-renderer" integrity="${integrity}" src="${base}export-transcript-document.js"></script><link id="transcript-stylesheet" rel="stylesheet" integrity="${integrity}" href="${base}export-transcript-document.css">`;
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: content.length,
      modifiedMs: 1,
    });
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content,
      encoding: 'utf-8',
      truncated: false,
    });
    // The renderer fetch never settles, so the placeholder stays on screen.
    // レンダラーの取得（fetch）が決して完了しないので、プレースホルダーが表示され続ける。
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel(
          {
            id: 'export-preview',
            kind: 'html',
            storage: 'workspace',
            source: 'client',
            status: 'available',
            title: 'export.html',
            workspacePath: 'export.html',
            mimeType: 'text/html; charset=utf-8',
            clientRetained: false,
            createdAt: '2026-09-16T00:00:00.000Z',
            updatedAt: '2026-09-16T00:00:00.000Z',
          },
          undefined,
          'zh-CN',
        ),
      ),
    );
    await flush();

    expect(container.textContent).toContain('正在加载预览...');
    expect(container.textContent).not.toContain('Loading preview...');
  });

  // 【補足】エクスポートプレビューの失敗を表示し、読み込み中のまま止まらないこと。
  it('surfaces a failed export preview instead of loading forever', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.23.4');
    const base = 'https://unpkg.com/@qwen-code/qwen-code@0.23.4/';
    const integrity = `sha384-${'a'.repeat(64)}`;
    const content = `<script id="transcript-document" type="application/json">{}</script><script id="transcript-renderer" integrity="${integrity}" src="${base}export-transcript-document.js"></script><link id="transcript-stylesheet" rel="stylesheet" integrity="${integrity}" href="${base}export-transcript-document.css">`;
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: content.length,
      modifiedMs: 1,
    });
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content,
      encoding: 'utf-8',
      truncated: false,
    });
    // An SRI mismatch rejects the renderer fetch; the panel must surface that
    // failure rather than leaving the placeholder up forever.
    //
    // 日本語
    // SRI（Subresource Integrity）の不一致でレンダラーの取得が拒否される。パネルはその失敗を表示し、
    // プレースホルダーを出したままにしてはならない。
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new TypeError('Integrity mismatch')),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel({
          id: 'export-preview',
          kind: 'html',
          storage: 'workspace',
          source: 'client',
          status: 'available',
          title: 'export.html',
          workspacePath: 'export.html',
          mimeType: 'text/html; charset=utf-8',
          clientRetained: false,
          createdAt: '2026-09-16T00:00:00.000Z',
          updatedAt: '2026-09-16T00:00:00.000Z',
        }),
      ),
    );
    await flushPreview();

    expect(container.textContent).toContain(
      'Could not load preview: Integrity mismatch',
    );
    expect(container.textContent).not.toContain('Loading preview...');
  });

  // 【補足】ソース⇔描画の切り替えで、一度構築したエクスポートプレビューを再利用すること（再取得しない）。
  it('reuses the built export preview when toggling between source and rendered views', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.23.4');
    const base = 'https://unpkg.com/@qwen-code/qwen-code@0.23.4/';
    const integrity = `sha384-${'a'.repeat(64)}`;
    const padding = 'x'.repeat(1024 * 1024 + 512);
    const content = `<script id="transcript-document" type="application/json">{"padding":"${padding}"}</script><script id="transcript-renderer" integrity="${integrity}" src="${base}export-transcript-document.js"></script><link id="transcript-stylesheet" rel="stylesheet" integrity="${integrity}" href="${base}export-transcript-document.css">`;
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: Buffer.byteLength(content),
      modifiedMs: 1,
    });
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content,
      encoding: 'utf-8',
      truncated: false,
    });
    const fetchMock = vi.fn(async () => new Response('verified bytes'));
    vi.stubGlobal('fetch', fetchMock);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel({
          id: 'export-preview-toggle',
          kind: 'html',
          storage: 'workspace',
          source: 'client',
          status: 'available',
          title: 'export-toggle.html',
          workspacePath: 'export-toggle.html',
          mimeType: 'text/html; charset=utf-8',
          clientRetained: false,
          createdAt: '2026-09-16T00:00:00.000Z',
          updatedAt: '2026-09-16T00:00:00.000Z',
        }),
      ),
    );
    await flushPreview();

    const clickToggle = (label: string) => {
      const button = Array.from(container.querySelectorAll('button')).find(
        (candidate) => candidate.textContent === label,
      );
      expect(button?.textContent).toBe(label);
      act(() => button!.click());
    };
    // Large documents open in source view; nothing is fetched until the user
    // asks for the rendered preview.
    //
    // 日本語
    // 大きな文書はソース表示で開く。ユーザーが描画プレビューを求めるまで何も取得しない。
    expect(container.querySelector('.cm-editor')).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    clickToggle('Render full preview');
    await flushPreview();
    expect(container.querySelector('iframe')).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    clickToggle('Show source');
    await flushPreview();
    expect(container.querySelector('.cm-editor')).not.toBeNull();

    clickToggle('Render full preview');
    await flushPreview();
    expect(container.querySelector('iframe')).not.toBeNull();
    // The remount must not re-fetch and re-encode the renderer assets.
    // 再マウントでレンダラーの資産を再取得・再エンコードしてはならない。
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】サイズ不明時に、1 MiB ゲートが内容を Blob にコピーせず判定すること（メモリ節約）。Blob を差し替えて呼び出しを監視する。
  it('gates a large preview without copying the content into a Blob when no size is known', async () => {
    const content = `<h1>Large document</h1>\n<!--${'中'.repeat(400_000)}-->`;
    // The stat never resolves, so neither the reader's sizeBytes nor a
    // catalog size is available: the 1 MiB gate must measure the seeded
    // preview content without allocating a Blob copy of it.
    //
    // 日本語
    // stat が決して解決しないので、リーダーの sizeBytes もカタログのサイズも得られない。
    // 1 MiB ゲートは、事前に渡されたプレビュー内容を Blob にコピーせずに計測しなければならない。
    mockWorkspaceActions.stat.mockReturnValue(new Promise(() => {}));
    const blobSpy = vi.fn();
    const OriginalBlob = globalThis.Blob;
    vi.stubGlobal(
      'Blob',
      class extends OriginalBlob {
        constructor(...args: ConstructorParameters<typeof Blob>) {
          blobSpy(...args);
          super(...args);
        }
      },
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[
              {
                id: 'large-export',
                kind: 'html',
                storage: 'workspace',
                source: 'client',
                status: 'available',
                title: 'large-export.html',
                workspacePath: 'large-export.html',
                mimeType: 'text/html; charset=utf-8',
                retention: 'ephemeral',
                clientRetained: false,
                createdAt: '2026-09-16T00:00:00.000Z',
                updatedAt: '2026-09-16T00:00:00.000Z',
              },
            ]}
            tabs={[
              {
                id: 'artifact:large-export',
                kind: 'artifact',
                title: 'large-export.html',
                artifactId: 'large-export',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
                previewContent: content,
              },
            ]}
            activeTabId="artifact:large-export"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    await flush();

    // The gate decided from the seeded content alone: source view first.
    // ゲートは事前に渡された内容だけで判定した: まずソース表示になる。
    expect(container.textContent).toContain(
      'File is large. Source is shown by default.',
    );
    expect(
      blobSpy.mock.calls.some(
        ([parts]) => Array.isArray(parts) && parts.includes(content),
      ),
    ).toBe(false);
  });

  // 【補足】成果物カタログの sizeBytes があれば、ファイルを読む前にそれで大きさを判定すること。
  it('uses the catalog sizeBytes for the large-document gate before the file is read', async () => {
    const content = '<h1>Small export</h1>';
    // The stat never resolves, so only the catalog sizeBytes threaded from
    // the artifact detail can drive the 1 MiB gate.
    //
    // 日本語
    // stat が決して解決しないので、成果物詳細から渡されたカタログの sizeBytes だけが 1 MiB ゲートを決められる。
    mockWorkspaceActions.stat.mockReturnValue(new Promise(() => {}));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[
              {
                id: 'catalog-sized-export',
                kind: 'html',
                storage: 'workspace',
                source: 'client',
                status: 'available',
                title: 'catalog-sized.html',
                workspacePath: 'catalog-sized.html',
                mimeType: 'text/html; charset=utf-8',
                sizeBytes: 2 * 1024 * 1024,
                retention: 'ephemeral',
                clientRetained: false,
                createdAt: '2026-09-16T00:00:00.000Z',
                updatedAt: '2026-09-16T00:00:00.000Z',
              },
            ]}
            tabs={[
              {
                id: 'artifact:catalog-sized-export',
                kind: 'artifact',
                title: 'catalog-sized.html',
                artifactId: 'catalog-sized-export',
                workspaceCwd: '/primary',
                workspaceId: 'primary-id',
                previewContent: content,
              },
            ]}
            activeTabId="artifact:catalog-sized-export"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
          />
        </I18nProvider>,
      ),
    );
    await flush();

    // Tiny content, large catalog size: the gate proves the threaded
    // sizeBytes won over measuring the content.
    //
    // 日本語
    // 内容は小さいがカタログ上のサイズは大きい: ゲートが内容の計測より渡された sizeBytes を優先したことを示す。
    expect(container.textContent).toContain(
      'File is large. Source is shown by default.',
    );
  });

  // 【補足】secondary ワークスペースのファイルを、上限付きの読み込み範囲（window）で読むこと。
  it('reads a secondary-workspace file through the capped preview window', async () => {
    mockSecondaryWorkspaceActions.fileStat.mockResolvedValue({
      type: 'file',
      sizeBytes: 2,
      modifiedMs: 1,
    });
    mockSecondaryWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: '{}',
      truncated: false,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel(
          {
            id: 'secondary-file',
            kind: 'file',
            storage: 'workspace',
            source: 'tool',
            status: 'available',
            title: 'report.json',
            workspacePath: 'report.json',
            retention: 'ephemeral',
            clientRetained: false,
            createdAt: '2026-09-16T00:00:00.000Z',
            updatedAt: '2026-09-16T00:00:00.000Z',
          },
          { workspaceCwd: '/secondary', workspaceId: 'secondary-id' },
        ),
      ),
    );
    await flush();

    expect(
      mockSecondaryWorkspaceActions.readWorkspaceFile,
    ).toHaveBeenCalledWith('report.json', { maxBytes: 256 * 1024 });
  });

  // 【補足】charset 付きの Markdown/HTML MIME タイプを文書として分類してプレビューすること。
  it.each([
    {
      label: 'Markdown',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# Charset Markdown',
    },
    {
      label: 'HTML',
      mimeType: 'text/html; charset=utf-8',
      content: '<h1>Charset HTML</h1>',
    },
  ])('previews document-classified $label MIME types', async (testCase) => {
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: testCase.content.length,
      modifiedMs: 1,
    });
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: testCase.content,
      truncated: false,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel({
          id: 'review-artifact',
          kind: 'document',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: `${testCase.label} preview`,
          workspacePath: 'reports/preview',
          mimeType: testCase.mimeType,
          retention: 'ephemeral',
          clientRetained: false,
          createdAt: '2026-08-23T00:00:00.000Z',
          updatedAt: '2026-08-23T00:00:00.000Z',
        }),
      ),
    );
    await flush();

    expect(mockWorkspaceActions.readWorkspaceFile).toHaveBeenCalledWith(
      'reports/preview',
      { maxBytes: 256 * 1024 },
    );
    if (testCase.label === 'Markdown') {
      expect(container.querySelector('h1')?.textContent).toBe(
        'Charset Markdown',
      );
    } else {
      expect(
        new DOMParser()
          .parseFromString(
            container.querySelector('iframe')!.srcdoc,
            'text/html',
          )
          .querySelector('iframe')!.srcdoc,
      ).toContain(testCase.content);
    }
  });

  // 【補足】テキスト読み込みが続きのカーソル無しで切り詰められた場合、バイト読み込みで全体を取得すること。
  it('loads the complete bytes when a text read is truncated without a cursor', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const content =
      '# Exported session\n\n' + '中'.repeat(100_000) + '\n\n## Later turn';
    const bytes = Buffer.from(content);
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: bytes.length,
      modifiedMs: 1,
    });
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: content.slice(0, 100),
      encoding: 'utf-8',
      truncated: true,
      hasMore: true,
      nextCursor: null,
    });
    mockWorkspaceActions.readFileBytes.mockImplementation(
      async (_path, { offset, maxBytes }) => {
        const chunk = bytes.subarray(offset, offset + maxBytes);
        return {
          contentBase64: chunk.toString('base64'),
          offset,
          returnedBytes: chunk.length,
          sizeBytes: bytes.length,
        };
      },
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel({
          id: 'review-artifact',
          kind: 'file',
          storage: 'workspace',
          source: 'client',
          status: 'available',
          title: 'qwen-code-export-2026-09-16T00-00-00-000Z.md',
          workspacePath: 'qwen-code-export-2026-09-16T00-00-00-000Z.md',
          mimeType: 'text/markdown; charset=utf-8',
          retention: 'ephemeral',
          clientRetained: false,
          createdAt: '2026-09-16T00:00:00.000Z',
          updatedAt: '2026-09-16T00:00:00.000Z',
        }),
      ),
    );
    await flush();

    expect(mockWorkspaceActions.readWorkspaceFile).toHaveBeenNthCalledWith(
      1,
      'qwen-code-export-2026-09-16T00-00-00-000Z.md',
      { maxBytes: 256 * 1024 },
    );
    expect(mockWorkspaceActions.readFileBytes).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Exported session');
    expect(container.textContent).toContain('Later turn');
    expect(container.textContent).not.toContain(
      'Preview is truncated because the file is too large.',
    );
  });

  // 【補足】html/md/txt の読み込みが失敗したら読み込み中表示をやめること。
  it.each(['html', 'md', 'txt'])(
    'stops showing loading when a %s file read fails',
    async (extension) => {
      mockWorkspaceActions.stat.mockResolvedValue({
        type: 'file',
        sizeBytes: 200,
        modifiedMs: 1,
      });
      mockWorkspaceActions.readWorkspaceFile.mockRejectedValue(
        new Error('File changed while loading.'),
      );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() =>
        root.render(
          artifactPanel({
            id: 'failed-preview',
            kind: extension === 'html' ? 'html' : 'file',
            storage: 'workspace',
            source: 'client',
            status: 'available',
            title: `failed.${extension}`,
            workspacePath: `failed.${extension}`,
            clientRetained: false,
            createdAt: '2026-09-16',
            updatedAt: '2026-09-16',
          }),
        ),
      );
      await flush();
      expect(container.textContent).toContain('File changed while loading.');
      expect(container.textContent).not.toMatch(/Loading (?:preview|file)/);
      expect(container.querySelector('iframe, .cm-editor')).toBeNull();
    },
  );

  // 【補足】既存のダウンロードサイズ上限を超えるフルプレビューは拒否すること。
  it('rejects a full preview above the existing download size ceiling', async () => {
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: 200 * 1024 * 1024,
      modifiedMs: 1,
    });
    mockWorkspaceActions.readWorkspaceFile.mockImplementation(async () => ({
      content: 'x',
      truncated: true,
      hasMore: true,
      nextCursor: null,
      returnedBytes: 256 * 1024,
    }));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel({
          id: 'review-artifact',
          kind: 'file',
          storage: 'workspace',
          source: 'client',
          status: 'available',
          title: 'qwen-code-export-2026-09-16T00-00-00-000Z.md',
          workspacePath: 'qwen-code-export-2026-09-16T00-00-00-000Z.md',
          mimeType: 'text/markdown; charset=utf-8',
          retention: 'ephemeral',
          clientRetained: false,
          createdAt: '2026-09-16T00:00:00.000Z',
          updatedAt: '2026-09-16T00:00:00.000Z',
        }),
      ),
    );
    await flush();

    expect(container.textContent).toContain(
      'File is too large to preview or download.',
    );
    expect(container.textContent).not.toMatch(/Loading (?:preview|file)/);
  });

  // 【補足】document 種別の成果物はダウンロード専用とし、プレビューしないこと。
  it('renders a document artifact as download-only and does not preview it', async () => {
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: 12,
      modifiedMs: 1,
    });
    mockWorkspaceActions.readWorkspaceFile.mockResolvedValue({
      content: 'PK\u0003\u0004',
      truncated: false,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel({
          id: 'review-artifact',
          kind: 'document',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'Q3 workbook',
          workspacePath: 'reports/q3.xls',
          retention: 'ephemeral',
          clientRetained: false,
          createdAt: '2026-08-18T00:00:00.000Z',
          updatedAt: '2026-08-18T00:00:00.000Z',
        }),
      ),
    );
    await flush();

    expect(container.textContent).toMatch(/Download/i);
    expect(container.querySelector('.cm-editor')).toBeNull();
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】missing の document 成果物は状態を表示し、ダウンロードを無効にすること。
  it('shows status and disables download for a missing document artifact', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel({
          id: 'review-artifact',
          kind: 'document',
          storage: 'workspace',
          source: 'tool',
          status: 'missing',
          title: 'Q3 workbook',
          workspacePath: 'reports/q3.xlsx',
          retention: 'ephemeral',
          clientRetained: false,
          createdAt: '2026-08-18T00:00:00.000Z',
          updatedAt: '2026-08-18T00:00:00.000Z',
        }),
      ),
    );
    await flush();

    expect(container.textContent).toMatch(/missing/i);
    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Download'),
    );
    expect(download).toBeTruthy();
    expect(download).toHaveProperty('disabled', true);
    expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.readFileBytes).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】stat がディレクトリを示すときはバイトを読まないこと。
  it('does not read workspace bytes when stat says the path is a directory', async () => {
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'directory',
      sizeBytes: 0,
      modifiedMs: 1,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        artifactPanel({
          id: 'review-artifact',
          kind: 'file',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'Legacy folder',
          workspacePath: 'exports',
          retention: 'ephemeral',
          clientRetained: false,
          createdAt: '2026-08-18T00:00:00.000Z',
          updatedAt: '2026-08-18T00:00:00.000Z',
        }),
      ),
    );
    await flush();

    expect(container.textContent).toMatch(/director/i);
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
  });
});

// 【補足】軌跡（trajectory。エージェントの実行履歴ビュー）への入口の検証。ホストが items に 'trajectory' を含め、
// かつ onOpenTrajectory を渡した場合だけ入口を出す。
describe('ArtifactPanel trajectory entry', () => {
  function renderPanel(props: {
    items?: readonly WebShellRightPanelItem[];
    onOpenTrajectory?: () => void;
    trajectoryTabId?: string;
    tabs?: ArtifactPanelTab[];
    activeTabId?: string | null;
  }) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={props.tabs ?? []}
            activeTabId={props.activeTabId ?? null}
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
            {...(props.items ? { items: props.items } : {})}
            {...(props.onOpenTrajectory
              ? { onOpenTrajectory: props.onOpenTrajectory }
              : {})}
            {...(props.trajectoryTabId
              ? { trajectoryTabId: props.trajectoryTabId }
              : {})}
          />
        </I18nProvider>,
      );
    });
    return container;
  }

  const entry = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="right-panel-open-trajectory"]',
    );

  // 【補足】ホストが求めていなければ入口を出さないこと。
  it('stays hidden for a host that did not ask for it', () => {
    // The default item set is unchanged by this feature, so a shell that
    // never mentions the trajectory looks exactly as it did before.
    //
    // 日本語
    // 既定の項目セットはこの機能で変わらないので、trajectory に触れないシェルの見た目は以前とまったく同じになる。
    const container = renderPanel({ onOpenTrajectory: () => {} });
    expect(entry(container)).toBeNull();
  });

  // 【補足】開くためのハンドラが無ければ入口を出さないこと。
  it('stays hidden when the host has no handler to open it with', () => {
    const container = renderPanel({ items: ['trajectory'] });
    expect(entry(container)).toBeNull();
  });

  // 【補足】空状態から trajectory を開けること。
  it('opens the trajectory from the empty state', () => {
    const onOpenTrajectory = vi.fn();
    const container = renderPanel({ items: ['trajectory'], onOpenTrajectory });
    const button = entry(container);
    expect(button).not.toBeNull();
    act(() => button!.click());
    expect(onOpenTrajectory).toHaveBeenCalledTimes(1);
  });

  // 【補足】そのセッションの trajectory タブが既にあれば入口を消すこと。
  it('drops the entry once the session already has a trajectory tab', () => {
    const container = renderPanel({
      items: ['trajectory'],
      onOpenTrajectory: () => {},
      trajectoryTabId: 'trajectory:s-1',
      tabs: [
        {
          id: 'trajectory:s-1',
          kind: 'trajectory',
          title: 'Trajectory',
          sessionId: 's-1',
        },
      ],
      activeTabId: 'trajectory:s-1',
    });
    expect(entry(container)).toBeNull();
  });

  // 【補足】開いているタブが別セッションのものなら入口を残すこと。
  it('keeps the entry when the open tab belongs to another session', () => {
    // Tabs outlive the session they were opened for — split view opens one per
    // pane, and a restored tab keeps its own. Hiding this session's entry
    // because some other session's tab is open leaves no way in at all.
    //
    // The trajectory is the only item this host lists, so the add menu's
    // trigger stands in for the item inside it: Radix does not render the
    // content until it is opened.
    //
    // 日本語
    // タブは開いた元のセッションより長く残る — 分割表示ではペインごとに 1 つ開き、復元されたタブは自分の
    // セッションを保持する。他セッションのタブが開いているからといってこのセッションの入口を隠すと、
    // 開く手段がまったく無くなる。
    //
    // このホストが列挙する項目は trajectory だけなので、追加メニューのトリガーをメニュー内の項目の代わりに
    // 検査する: Radix はメニューを開くまで中身を描画しないため。
    const otherSessionTab: ArtifactPanelTab = {
      id: 'trajectory:s-1',
      kind: 'trajectory',
      title: 'Trajectory',
      sessionId: 's-1',
    };
    const addButton = (container: HTMLElement) =>
      container.querySelector('[aria-label="Add panel"]');

    const other = renderPanel({
      items: ['trajectory'],
      onOpenTrajectory: () => {},
      trajectoryTabId: 'trajectory:s-2',
      tabs: [otherSessionTab],
      activeTabId: 'trajectory:s-1',
    });
    expect(addButton(other)).not.toBeNull();

    const own = renderPanel({
      items: ['trajectory'],
      onOpenTrajectory: () => {},
      trajectoryTabId: 'trajectory:s-1',
      tabs: [otherSessionTab],
      activeTabId: 'trajectory:s-1',
    });
    expect(addButton(own)).toBeNull();
  });

  // 【補足】trajectory タブの本体を描画すること。
  it('renders the trajectory tab body', () => {
    const container = renderPanel({
      items: ['trajectory'],
      onOpenTrajectory: () => {},
      tabs: [
        {
          id: 'trajectory:s-1',
          kind: 'trajectory',
          title: 'Trajectory',
          sessionId: 's-1',
        },
      ],
      activeTabId: 'trajectory:s-1',
    });
    expect(
      container.querySelector('[data-testid="trajectory-panel"]'),
    ).not.toBeNull();
  });
});

// 【補足】PDF / DOCX などバイナリ文書のプレビュー検証。beforeEach で docx-preview のレンダラー、Blob（Node 実装）、
// createObjectURL/revokeObjectURL をスタブし、ワークスペースから PDF バイトを返すよう設定する。
// この describe の末尾付近には、セッション単位のスケジュール済みタスク停止のテストも置かれている。
describe('ArtifactPanel binary document previews', () => {
  // 【補足】bytes は PDF ヘッダーだけのダミー PDF。pdfArtifact は PDF 成果物を作り、mountPdf は描画先を用意する。
  const bytes = Buffer.from('%PDF-1.7');
  function pdfArtifact(patch: Partial<DaemonSessionArtifact> = {}) {
    return {
      ...codeReviewArtifact(),
      kind: 'pdf',
      metadata: undefined,
      workspacePath: 'reports/Report.PDF',
      ...patch,
    };
  }
  function mountPdf() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    return { root, container };
  }
  beforeEach(() => {
    mockDocxRender
      .mockReset()
      .mockImplementation(async (data: ArrayBuffer, body: HTMLElement) => {
        body.textContent = Buffer.from(data).toString();
      });
    vi.stubGlobal('Blob', NodeBlob);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:pdf-preview'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: bytes.length,
      modifiedMs: 1,
    });
    mockWorkspaceActions.readFileBytes.mockResolvedValue({
      contentBase64: bytes.toString('base64'),
      offset: 0,
      returnedBytes: bytes.length,
      sizeBytes: bytes.length,
    });
  });

  // 【補足】種別やメタデータが異なっても、PDF 拡張子の成果物をバイナリとして読み込むこと。
  it.each([
    {
      kind: 'document',
      workspacePath: 'reports/Report.PDF',
      mimeType: 'text/markdown',
    },
    { workspacePath: 'report', mimeType: 'APPLICATION/PDF; charset=binary' },
    { workspacePath: 'report' },
    { status: 'changed' },
  ])('loads PDF artifacts as binary: %j', async (patch) => {
    const { root, container } = mountPdf();
    act(() => root.render(artifactPanel(pdfArtifact(patch))));
    await flush();
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe(
      'blob:pdf-preview',
    );
    expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.readFileBytes).toHaveBeenCalledWith(
      patch.workspacePath ?? 'reports/Report.PDF',
      { offset: 0, maxBytes: 256 * 1024 },
    );
    expect(mockWorkspaceActions.stat).toHaveBeenCalledTimes(2);
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob;
    expect(blob.type).toBe('application/pdf');
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(bytes);
  });

  // 【補足】大きな PDF は要求されるまでネイティブビューアーに読み込まないこと（先に範囲プレビューを表示）。
  it('only loads a large PDF into the native viewer after it is requested', async () => {
    const sizeBytes = 4 * 1024 * 1024;
    const fixture = Buffer.alloc(sizeBytes);
    bytes.copy(fixture);
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes,
      modifiedMs: 1,
    });
    mockWorkspaceActions.readFileBytes.mockImplementation(
      async (
        _path: string,
        { offset, maxBytes }: { offset: number; maxBytes: number },
      ) => {
        const chunk = fixture.subarray(offset, offset + maxBytes);
        return {
          contentBase64: chunk.toString('base64'),
          offset,
          returnedBytes: chunk.length,
          sizeBytes,
        };
      },
    );
    const { root, container } = mountPdf();
    const artifact = pdfArtifact();
    act(() => root.render(artifactPanel(artifact)));
    await vi.waitFor(async () => {
      await flushPreview();
      expect(container.querySelector('[data-pdf-size]')?.textContent).toBe(
        'Open full PDF',
      );
    });
    expect(mockWorkspaceActions.stat).toHaveBeenCalledTimes(1);
    expect(mockWorkspaceActions.readFileBytes).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')).toBeNull();

    const updatedHeader = '%PDF-1.6';
    fixture.write(updatedHeader);
    mockWorkspaceActions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes,
      modifiedMs: 2,
    });
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-pdf-size]')!.click(),
    );
    await flush();
    expect(container.querySelector('[data-pdf-size]')).toBeNull();
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe(
      'blob:pdf-preview',
    );
    expect(mockWorkspaceActions.stat).toHaveBeenCalledTimes(3);
    expect(mockWorkspaceActions.readFileBytes).toHaveBeenCalledTimes(16);
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob;
    expect(blob.size).toBe(sizeBytes);
    expect(await blob.slice(0, updatedHeader.length).text()).toBe(
      updatedHeader,
    );

    act(() =>
      root.render(
        artifactPanel({ ...artifact, updatedAt: '2026-10-20T00:00:00Z' }),
      ),
    );
    await flush();
    expect(container.querySelector('[data-pdf-size]')).not.toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(mockWorkspaceActions.stat).toHaveBeenCalledTimes(4);
    expect(mockWorkspaceActions.readFileBytes).toHaveBeenCalledTimes(16);
  });

  // 【補足】missing/expired の PDF は読まないこと。
  it.each(['missing', 'expired'])(
    'does not read a %s PDF artifact',
    async (status) => {
      const { root, container } = mountPdf();
      act(() => root.render(artifactPanel(pdfArtifact({ status }))));
      await flush();
      expect(container.querySelector('iframe')).toBeNull();
      expect(container.textContent).toContain(status);
      expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.readFileBytes).not.toHaveBeenCalled();
    },
  );

  // 【補足】missing/expired の DOCX も読まないこと。
  it.each(['missing', 'expired'])(
    'does not read a %s DOCX artifact',
    async (status) => {
      const { root, container } = mountPdf();
      act(() =>
        root.render(
          artifactPanel(
            pdfArtifact({
              kind: 'document',
              workspacePath: 'reports/Report.DOCX',
              status,
            }),
          ),
        ),
      );
      await flush();
      expect(container.querySelector('iframe')).toBeNull();
      expect(container.textContent).toContain(status);
      expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.readFileBytes).not.toHaveBeenCalled();
    },
  );

  // 【補足】読み込み失敗を再試行でき、バージョン変更時とアンマウント時に blob URL を解放すること。
  it('retries a failed read and releases URLs on version changes and unmount', async () => {
    mockWorkspaceActions.readFileBytes.mockRejectedValueOnce(
      new Error('Read failed'),
    );
    const { root, container } = mountPdf();
    const artifact = pdfArtifact();
    act(() => root.render(artifactPanel(artifact)));
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Read failed',
    );
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Try again',
    );
    expect(retry).toBeDefined();
    act(() => retry!.click());
    await flush();
    expect(container.querySelector('iframe')).not.toBeNull();
    act(() =>
      root.render(
        artifactPanel({ ...artifact, updatedAt: '2026-10-20T00:00:00Z' }),
      ),
    );
    await flush();
    expect(mockWorkspaceActions.readFileBytes).toHaveBeenCalledTimes(3);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    act(() => root.render(null));
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  // 【補足】アンマウント後に届いた PDF 読み込み結果は無視すること。
  it('ignores a pending PDF read after unmount', async () => {
    let finish!: (value: {
      contentBase64: string;
      offset: number;
      returnedBytes: number;
      sizeBytes: number;
    }) => void;
    mockWorkspaceActions.readFileBytes.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { root } = mountPdf();
    act(() => root.render(artifactPanel(pdfArtifact())));
    await flush();
    act(() => root.render(null));
    await act(async () =>
      finish({
        contentBase64: bytes.toString('base64'),
        offset: 0,
        returnedBytes: bytes.length,
        sizeBytes: bytes.length,
      }),
    );
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  // 【補足】PDF/DOCX の読み込みが選択されたワークスペースだけを使うこと。
  it.each(['PDF', 'DOCX'])(
    'uses only the selected workspace for a %s read',
    async (extension) => {
      mockWorkspace.capabilities.features = ['workspace_qualified_rest_core'];
      mockSecondaryWorkspaceActions.fileStat.mockResolvedValue({
        type: 'file',
        sizeBytes: bytes.length,
        modifiedMs: 1,
      });
      mockSecondaryWorkspaceActions.readWorkspaceFileBytes.mockResolvedValue({
        contentBase64: bytes.toString('base64'),
        offset: 0,
        returnedBytes: bytes.length,
        sizeBytes: bytes.length,
      });
      const { root, container } = mountPdf();
      act(() =>
        root.render(
          artifactPanel(
            pdfArtifact({
              kind: extension === 'PDF' ? 'pdf' : 'document',
              workspacePath: `reports/Report.${extension}`,
            }),
            {
              workspaceCwd: '/secondary',
              workspaceId: 'secondary-id',
            },
          ),
        ),
      );
      if (extension === 'DOCX') {
        act(() =>
          container.querySelector('iframe')!.dispatchEvent(new Event('load')),
        );
      }
      await flush();
      expect(
        container.querySelector(
          extension === 'DOCX' ? '[data-web-shell-docx-preview]' : 'iframe',
        ),
      ).not.toBeNull();
      expect(
        mockSecondaryWorkspaceActions.readWorkspaceFileBytes,
      ).toHaveBeenCalled();
      expect(mockWorkspaceActions.stat).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.readFileBytes).not.toHaveBeenCalled();
    },
  );

  // 【補足】available/changed の DOCX をバイナリとして読み込むこと。
  it.each(['available', 'changed'])(
    'loads a %s DOCX artifact as binary',
    async (status) => {
      const { root, container } = mountPdf();
      act(() =>
        root.render(
          artifactPanel(
            pdfArtifact({
              kind: 'document',
              workspacePath: 'report.docx',
              status,
            }),
          ),
        ),
      );
      const preview = container.querySelector('[data-web-shell-docx-preview]')!;
      expect(preview).not.toBeNull();
      act(() =>
        preview.querySelector('iframe')!.dispatchEvent(new Event('load')),
      );
      await flushPreview();
      expect(mockWorkspaceActions.readFileBytes).toHaveBeenCalledWith(
        'report.docx',
        { offset: 0, maxBytes: 256 * 1024 },
      );
      expect(mockWorkspaceActions.readWorkspaceFile).not.toHaveBeenCalled();
      expect(preview.querySelector('iframe')!.style.visibility).toBe('visible');
      expect(
        preview.querySelector('iframe')!.contentDocument!.body.textContent,
      ).toBe(bytes.toString());
    },
  );

  // 【補足】同じパスが別の所有ワークスペースに移ったら、保留中の DOCX 読み込みを置き換えること。
  it('replaces a pending DOCX read when the same path moves to another workspace owner', async () => {
    let finish!: (value: {
      contentBase64: string;
      offset: number;
      returnedBytes: number;
      sizeBytes: number;
    }) => void;
    mockWorkspaceActions.readFileBytes.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const secondaryBytes = Buffer.from('Secondary DOCX content');
    mockSecondaryWorkspaceActions.fileStat.mockResolvedValue({
      type: 'file',
      sizeBytes: secondaryBytes.length,
      modifiedMs: 2,
    });
    mockSecondaryWorkspaceActions.readWorkspaceFileBytes.mockResolvedValue({
      contentBase64: secondaryBytes.toString('base64'),
      offset: 0,
      returnedBytes: secondaryBytes.length,
      sizeBytes: secondaryBytes.length,
    });
    const artifact = pdfArtifact({
      kind: 'document',
      workspacePath: 'report.docx',
    });
    const { root, container } = mountPdf();
    act(() => root.render(artifactPanel(artifact)));
    act(() =>
      container.querySelector('iframe')!.dispatchEvent(new Event('load')),
    );
    await flush();
    expect(mockWorkspaceActions.readFileBytes).toHaveBeenCalledTimes(1);
    act(() =>
      root.render(
        artifactPanel(artifact, {
          workspaceCwd: '/secondary',
          workspaceId: 'secondary-id',
        }),
      ),
    );
    act(() =>
      container.querySelector('iframe')!.dispatchEvent(new Event('load')),
    );
    await flushPreview();
    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/secondary',
    );
    expect(mockSecondaryWorkspaceActions.fileStat).toHaveBeenCalledTimes(2);
    expect(
      mockSecondaryWorkspaceActions.readWorkspaceFileBytes,
    ).toHaveBeenCalledWith('report.docx', { offset: 0, maxBytes: 256 * 1024 });
    expect(mockWorkspaceActions.readFileBytes).toHaveBeenCalledTimes(1);
    expect(mockWorkspaceActions.stat).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-web-shell-docx-preview] iframe')!
        .contentDocument!.body.textContent,
    ).toBe(secondaryBytes.toString());
    await act(async () =>
      finish({
        contentBase64: bytes.toString('base64'),
        offset: 0,
        returnedBytes: bytes.length,
        sizeBytes: bytes.length,
      }),
    );
    expect(
      container.querySelector('iframe')!.contentDocument!.body.textContent,
    ).toBe(secondaryBytes.toString());
    expect(mockDocxRender).toHaveBeenCalledTimes(1);
  });

  // 【補足】ネイティブ PDF ビューアーが無い環境（pdfViewerEnabled: false）でも PDF をダウンロードできること。
  it('keeps PDF bytes downloadable when the native viewer is unavailable', async () => {
    vi.stubGlobal('navigator', { pdfViewerEnabled: false });
    const { root, container } = mountPdf();
    act(() => root.render(artifactPanel(pdfArtifact())));
    await flush();
    expect(container.querySelector('iframe')).toBeNull();
    const download = container.querySelector<HTMLAnchorElement>('a[download]');
    expect(download?.getAttribute('href')).toBe('blob:pdf-preview');
    expect(download?.download).toBe('Report.PDF');
  });

  // 【補足】ここからはセッション単位のスケジュール済みタスク停止のテスト（PDF とは無関係だがこの describe に置かれている）。
  // 一時停止中でも生きているセッションタスクを停止できること。
  it('allows stopping a paused but live session-scoped scheduled task', async () => {
    const onCancelSessionScheduledTask = vi.fn().mockResolvedValue(true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const task = {
      id: 'cron-paused-live',
      toolCallId: 'create-paused-live',
      title: 'Paused release monitor',
      cron: '*/5 * * * *',
      prompt: 'Paused release monitor',
      recurring: true,
      durable: false,
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'scheduled-task:paused:cron-paused-live',
                kind: 'scheduled_task',
                title: 'Paused release monitor',
                task,
                sourceSessionId: 'session-live',
              },
            ]}
            activeTabId="scheduled-task:paused:cron-paused-live"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
            liveSessionScheduledTasks={
              new Map([
                [
                  scheduledTaskRuntimeKey({
                    id: 'cron-paused-live',
                    scope: 'session',
                    source: 'cron',
                  }),
                  {
                    id: 'cron-paused-live',
                    source: 'cron' as const,
                    cronExpr: '*/5 * * * *',
                    prompt: 'Paused release monitor',
                    recurring: true,
                    enabled: false,
                    createdAt: 1,
                    expiresAt: null,
                    lastFiredAt: null,
                    nextRunAt: Date.now() + 60_000,
                  },
                ],
              ])
            }
            liveSessionScheduledTasksOwnerSessionId="session-live"
            hasLiveSessionScheduledSnapshot
            onCancelSessionScheduledTask={onCancelSessionScheduledTask}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain(
      'Paused in this session. Stopping removes the remaining schedule.',
    );
    const stopButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Stop task');
    expect(stopButton).toBeDefined();
    expect(stopButton?.disabled).toBe(false);

    await act(async () => {
      stopButton?.click();
      await Promise.resolve();
    });
    expect(onCancelSessionScheduledTask).toHaveBeenCalledWith(
      'cron-paused-live',
      'cron',
    );
    expect(container.textContent).toContain(
      'This session-scoped scheduled task is no longer active.',
    );
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Stop task',
      ),
    ).toBeUndefined();
  });

  // 【補足】アクティブなセッションタスクを ArtifactPanel から停止できること。
  it('allows stopping an active session-scoped scheduled task from ArtifactPanel', async () => {
    const onCancelSessionScheduledTask = vi.fn().mockResolvedValue(true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const liveTask = {
      id: 'cron-live-1',
      source: 'cron' as const,
      cronExpr: '*/5 * * * *',
      prompt: 'Poll build status',
      recurring: true,
      createdAt: 1_000,
      expiresAt: 100_000,
      lastFiredAt: null,
      nextRunAt: 60_000,
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'scheduled-task:session:cron-live-1',
                kind: 'scheduled_task',
                title: 'Poll build status',
                task: {
                  id: 'cron-live-1',
                  toolCallId: 'tool-cron-1',
                  title: 'Poll build status',
                  cron: '*/5 * * * *',
                  prompt: 'Poll build status',
                  recurring: true,
                  durable: false,
                },
              },
            ]}
            activeTabId="scheduled-task:session:cron-live-1"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
            liveSessionScheduledTasks={
              new Map([
                [
                  scheduledTaskRuntimeKey({ ...liveTask, scope: 'session' }),
                  liveTask,
                ],
              ])
            }
            hasLiveSessionScheduledSnapshot
            onCancelSessionScheduledTask={onCancelSessionScheduledTask}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain(
      'Active in this session. Stopping cancels future runs immediately.',
    );
    const stopButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Stop task',
    );
    expect(stopButton).toBeDefined();
    await act(async () => {
      stopButton?.click();
      await Promise.resolve();
    });
    expect(onCancelSessionScheduledTask).toHaveBeenCalledWith(
      'cron-live-1',
      'cron',
    );
    expect(container.textContent).toContain(
      'This session-scoped scheduled task is no longer active.',
    );
  });

  // 【補足】履歴上のタスクに、他セッションのライブスナップショットを流用しないこと。
  it('does not borrow another session live snapshot for a historical task', () => {
    const onCancelSessionScheduledTask = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const task = {
      id: 'cron-from-session-b',
      toolCallId: 'tool-session-b',
      title: 'Poll build status',
      cron: '*/5 * * * *',
      prompt: 'Poll build status',
      recurring: true,
      durable: false,
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'scheduled-task:session-b:cron-from-session-b',
                kind: 'scheduled_task',
                title: 'Poll build status',
                task,
                sourceSessionId: 'session-b',
              },
            ]}
            activeTabId="scheduled-task:session-b:cron-from-session-b"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
            liveSessionScheduledTasks={new Map()}
            liveSessionScheduledTasksOwnerSessionId="session-a"
            hasLiveSessionScheduledSnapshot
            onCancelSessionScheduledTask={onCancelSessionScheduledTask}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain(
      'Showing the snapshot from when it was created.',
    );
    expect(container.textContent).not.toContain('no longer active');
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Stop task',
      ),
    ).toBeUndefined();
    expect(onCancelSessionScheduledTask).not.toHaveBeenCalled();
  });

  // 【補足】セッションタスクのキャンセル失敗を表示し、黙ってスナップショットを出すだけにしないこと。
  it('surfaces a failed session-scoped cancellation instead of a silent snapshot', async () => {
    const onCancelSessionScheduledTask = vi.fn().mockResolvedValue(false);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const liveTask = {
      id: 'cron-refused-1',
      source: 'cron' as const,
      cronExpr: '*/5 * * * *',
      prompt: 'Poll build status',
      recurring: true,
      createdAt: 1_000,
      expiresAt: 100_000,
      lastFiredAt: null,
      nextRunAt: 60_000,
      enabled: true,
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'scheduled-task:session:cron-refused-1',
                kind: 'scheduled_task',
                title: 'Poll build status',
                task: {
                  id: 'cron-refused-1',
                  toolCallId: 'tool-cron-refused',
                  title: 'Poll the build',
                  cron: '*/5 * * * *',
                  prompt: 'Poll build status',
                  recurring: true,
                  durable: false,
                },
              },
            ]}
            activeTabId="scheduled-task:session:cron-refused-1"
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
            liveSessionScheduledTasks={
              new Map([
                [
                  scheduledTaskRuntimeKey({ ...liveTask, scope: 'session' }),
                  liveTask,
                ],
              ])
            }
            hasLiveSessionScheduledSnapshot
            onCancelSessionScheduledTask={onCancelSessionScheduledTask}
          />
        </I18nProvider>,
      );
    });

    const stopButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Stop task',
    );
    expect(stopButton).toBeDefined();
    await act(async () => {
      stopButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCancelSessionScheduledTask).toHaveBeenCalledWith(
      'cron-refused-1',
      'cron',
    );
    expect(container.textContent).toContain(
      'Failed to stop the scheduled task',
    );
    expect(container.textContent).not.toContain(
      'Showing the snapshot from when it was created.',
    );
    expect(stopButton?.disabled).toBe(false);
  });
});

// 【補足】タスク説明機能（ヘッダーの「?」でアクティブなタスクについて質問する）の検証。explainTask/onExplainTask/
// taskExplanation の props に応じて、ボタンの表示と回答のミラー表示が変わる。
describe('ArtifactPanel task explanation', () => {
  const task: DaemonSessionShellTaskStatus = {
    kind: 'shell',
    id: 'shell-1',
    label: 'npm run dev',
    description: 'npm run dev',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 5_000,
    command: 'npm run dev',
    cwd: '/work/project',
  };

  type ExplainPanelProps = {
    explainTask?: DaemonSessionShellTaskStatus | null;
    onExplainTask?: (task: DaemonSessionShellTaskStatus) => void;
    taskExplanation?: {
      messageId: string;
      taskId: string;
      question: string;
      answer: string;
      isPending: boolean;
    } | null;
  };

  // 【補足】シェルタスクタブを描画し、props を変えて再描画できる rerender を返すヘルパー。
  function renderExplainPanel(props: ExplainPanelProps) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    mockActions.getTaskRuntime.mockImplementation(() => new Promise(() => {}));
    const element = (p: ExplainPanelProps) => (
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[
            { id: 'shell:shell-1', kind: 'shell', title: task.command, task },
          ]}
          activeTabId="shell:shell-1"
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
          explainTask={p.explainTask === undefined ? task : p.explainTask}
          onExplainTask={p.onExplainTask}
          taskExplanation={p.taskExplanation}
        />
      </I18nProvider>
    );
    act(() => {
      root.render(element(props));
    });
    return {
      container,
      root,
      rerender: (p: ExplainPanelProps) =>
        act(() => {
          root.render(element(p));
        }),
    };
  }

  // 【補足】アクティブなタスクについて質問する「?」をヘッダーに出すこと。
  it('offers a header "?" that asks about the active task', () => {
    const onExplainTask = vi.fn();
    const { container } = renderExplainPanel({ onExplainTask });
    const explain = container.querySelector<HTMLButtonElement>(
      '[data-testid="artifact-panel-explain"]',
    );
    expect(explain).not.toBeNull();
    expect(explain?.getAttribute('aria-label')).toBe(
      'Explain task: npm run dev',
    );
    act(() => explain?.click());
    expect(onExplainTask).toHaveBeenCalledExactlyOnceWith(task);
  });

  // 【補足】説明可能なタスクが無ければ「?」を出さないこと。
  it('renders no "?" without an explainable task', () => {
    const { container } = renderExplainPanel({
      explainTask: null,
      onExplainTask: vi.fn(),
    });
    expect(
      container.querySelector('[data-testid="artifact-panel-explain"]'),
    ).toBeNull();
  });

  // 【補足】説明がアクティブなタスクに一致するとき、その場に回答をミラー表示すること。
  it('mirrors the explanation in place when it matches the active task', () => {
    const { container, rerender } = renderExplainPanel({
      onExplainTask: vi.fn(),
      taskExplanation: {
        messageId: 'm1',
        taskId: 'shell-1',
        question: 'Explain what this task is doing: npm run dev',
        answer: 'It runs the dev server.',
        isPending: false,
      },
    });
    const block = container.querySelector(
      '[data-testid="artifact-panel-explanation"]',
    );
    expect(block).not.toBeNull();
    expect(block?.textContent).toContain(
      'Explain what this task is doing: npm run dev',
    );
    expect(block?.textContent).toContain('It runs the dev server.');
    // A button-triggered explanation is not a typed /btw command.
    // ボタンから起動した説明は、入力された /btw コマンドではない（表示に /btw を含めない）。
    expect(block?.textContent).not.toContain('/btw');
    // The mirror has no focusable surface of its own, so the composer
    // panel's key hints would advertise keys that act on whatever control
    // holds focus (Enter on the header "?" re-asks the question).
    //
    // 日本語
    // ミラー表示自体はフォーカスを受ける要素を持たないので、コンポーザーパネルのキー操作ヒントを出すと、
    // フォーカス中の別要素に作用するキーを案内してしまう（ヘッダーの「?」上で Enter を押すと質問をやり直す）。
    expect(block?.textContent).not.toContain('Press Space');

    rerender({
      onExplainTask: vi.fn(),
      taskExplanation: {
        messageId: 'm2',
        taskId: 'shell-1',
        question: 'Explain what this task is doing: npm run dev',
        answer: '',
        isPending: true,
      },
    });
    const pendingBlock = container.querySelector(
      '[data-testid="artifact-panel-explanation"]',
    );
    expect(pendingBlock?.textContent).not.toContain('Ctrl+C');
  });

  // 【補足】別タスクの説明はミラー表示しないこと。
  it('does not mirror an explanation for another task', () => {
    const { container } = renderExplainPanel({
      onExplainTask: vi.fn(),
      taskExplanation: {
        messageId: 'm1',
        taskId: 'other-task',
        question: 'Explain what this task is doing: other',
        answer: 'About another task.',
        isPending: false,
      },
    });
    expect(
      container.querySelector('[data-testid="artifact-panel-explanation"]'),
    ).toBeNull();
  });

  // 【補足】新しい質問で置き換わったら、ミラー表示の回答を再マウントすること。
  it('remounts the mirrored answer when a new ask replaces the old one', () => {
    const explanation = (messageId: string) => ({
      messageId,
      taskId: 'shell-1',
      question: 'Explain what this task is doing: npm run dev',
      answer: 'It runs the dev server.',
      isPending: false,
    });
    const { container, rerender } = renderExplainPanel({
      onExplainTask: vi.fn(),
      taskExplanation: explanation('m1'),
    });
    const contentSelector =
      '[data-testid="artifact-panel-explanation"] [data-web-shell-btw-content]';
    const first = container.querySelector(contentSelector);
    expect(first).not.toBeNull();

    rerender({ onExplainTask: vi.fn(), taskExplanation: explanation('m2') });

    const second = container.querySelector(contentSelector);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
  });

  // 【補足】数 KB の長いラベルは、ヘッダーの aria-label では抜粋にすること。
  it('excerpts a multi-KB label in the header aria label', () => {
    const longTask = {
      ...task,
      label: 'echo ' + 'x'.repeat(4_000),
      command: 'echo ' + 'x'.repeat(4_000),
    };
    const { container } = renderExplainPanel({
      explainTask: longTask,
      onExplainTask: vi.fn(),
    });
    const aria =
      container
        .querySelector('[data-testid="artifact-panel-explain"]')
        ?.getAttribute('aria-label') ?? '';
    expect(aria.length).toBeLessThanOrEqual(150);
    expect(aria).toContain('…');
  });
});
