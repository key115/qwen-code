/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Routing tests for OpenTuiDialogMount (Batch 5 slice 2). The mount is the
 * exhaustive `request.dialog -> dialog component` switch; every child dialog is
 * stubbed to a text marker that also records the props it received, so the
 * wiring is observable without booting a renderer:
 *
 *  - each of the 25 OpenTuiDialogRequest kinds renders its own dialog marker;
 *  - the callbacks the mount hands a dialog do the real thing — persist through
 *    the data helpers, reach the composer owner, or report a seam this shell
 *    does not wire rather than closing over a no-op;
 *  - a dialog outcome ink writes to the transcript reaches both the transcript
 *    and the chat recording, while one ink keeps transient stays on the shell's
 *    notice slot;
 *  - the help request routes to HelpOverlay and drives tab/scroll keys through
 *    the mount's own useKeyboard handler;
 *  - an unknown dialog kind hits the never-default and throws.
 *
 * Child-dialog internals (data builders, selection semantics) are covered by
 * their own suites; the fake renderer never boots here.
 *
 * 日本語
 * OpenTuiDialogMount（Batch 5 スライス 2）の振り分け（ルーティング）テスト。このマウント部品は
 * `request.dialog -> ダイアログコンポーネント` の網羅的な switch である。子ダイアログはすべて、
 * 受け取った props を記録しつつテキストのマーカーを描くだけのスタブに置き換えているので、
 * レンダラーを起動せずに配線（どの props が渡されたか）を観察できる:
 *
 *  - 25 種類の OpenTuiDialogRequest それぞれが、自分のダイアログのマーカーを描画すること
 *  - マウントがダイアログに渡すコールバックが本当に仕事をすること。つまり、データ用ヘルパーを通して
 *    永続化する、入力欄（composer）の持ち主に届く、あるいはこのシェルが配線していない接続点なら
 *    何もしない関数（no-op）で黙って閉じるのではなくその旨を報告する
 *  - ink がトランスクリプトに書き込むダイアログの結果は、トランスクリプトとチャット記録の両方に届き、
 *    ink が一時表示にとどめるものはシェルの通知枠に出ること
 *  - ヘルプ要求は HelpOverlay に振り分けられ、タブ切替・スクロールのキーはマウント自身の
 *    useKeyboard ハンドラーで処理されること
 *  - 未知のダイアログ種別は never 型の default 分岐に到達して例外を投げること
 *
 * 子ダイアログの内部（データ構築、選択の意味論）はそれぞれのテストスイートで検証済みであり、
 * ここでは偽のレンダラーすら起動しない。
 */

// 【補足】このファイルの役割: opentui-dialog-mount.tsx（OpenTuiDialogMount）のテスト。
// /theme, /model, /settings などのスラッシュコマンドは OpenTuiDialogRequest（commands-registry.ts）を
// 返し、opentui-app-shell.tsx がそれを OpenTuiDialogMount に渡して該当ダイアログを表示する。
// ここでは「正しいダイアログに振り分けられるか」「正しい props（コールバック・高さの予算など）が
// 渡されるか」を、各ダイアログをスタブ化して props を記録する方式で検証する。
// 【補足】TypeScript の never による網羅チェック: switch の default で値を never 型として扱うと、
// 新しい種別を追加して case を書き忘れたときにコンパイルエラーになる（Java の sealed + switch に近い）。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { OpenTuiDialogMount } from './opentui-dialog-mount.js';
import { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import { AppEvent } from '../../utils/events.js';
import {
  addWorkspaceDirectory,
  applyExtensionUpdate,
  applyExtensionUpdateCheck,
  applyModelSelection,
  applyMcpServerAction,
  applyThemeSelection,
  removeWorkspaceDirectory,
} from './dialog-data.js';
import type { OpenTuiDialogRequest } from './commands-registry.js';
import type { OpenTuiAppHost } from './opentui-host.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】モック間で共有する状態（vi.hoisted で vi.mock より先に評価される）。
//   - keyboardHandlers: useKeyboard() に登録されたキー入力ハンドラー。テストからキー入力を送るのに使う
//   - dialogProps: スタブ化した各ダイアログが最後に受け取った props（ダイアログ名 → props）
//   - buildJsxRuntime: OpenTUI の box/text を div/span に置き換える JSX ランタイム
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    dialogProps: {} as Record<string, Record<string, unknown>>,
    /** Line count the stubbed help-content builders report, to pin the scroll bound. （スタブ化したヘルプ内容の構築関数が返す行数。スクロール上限を固定するために使う） */
    helpLineCount: 0,
  };
  // Renders the dialog-name marker but keeps the props the mount passed, so
  // wiring (callbacks, data builders) stays observable from these tests.
  // ダイアログ名のマーカー文字列だけを描画しつつ、マウントが渡した props を保存する。
  // これにより配線（コールバック、データ構築関数）をテストから観察できる。
  function stub(name: string) {
    return (props: Record<string, unknown>) => {
      state.dialogProps[name] = props;
      return name;
    };
  }
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          key === undefined ? null : { key },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime, stub };
});

vi.mock('@opentui/react', () => ({
  useKeyboard: (handler: (key: unknown) => void) => {
    // The real hook keeps one live registration; this runs per render, so drop
    // the previous render's handler instead of replaying keys through it.
    // 本物のフックは有効な登録を 1 つだけ保持する。このモックは描画ごとに呼ばれるので、
    // 前回の描画のハンドラーを捨て、古いハンドラーにキーを流さないようにする。
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.keyboardHandlers.push(handler);
  },
  useTerminalDimensions: () => ({ width: 120, height: 40 }),
  useRenderer: () => ({
    addInputHandler: () => {},
    removeInputHandler: () => {},
  }),
}));

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

// The real theme/key-map/help-content/dialog-data modules pull the native FFI
// and heavier transitive deps; stub the surface the mount touches.
// 本物の theme / key-map / help-content / dialog-data モジュールはネイティブ FFI や重い依存を
// 芋づる式に読み込むので、マウントが触れる部分だけをスタブ化する。
// 【補足】help-content のスタブは helpLineCount 行の空行を返し、ウィンドウ行数やスクロール上限の
// 計算式だけ本物に近い形で再現している。dialog-data の永続化系関数は vi.fn() にして呼び出しを検査する。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
vi.mock('./key-map.js', () => ({
  toOriginalKey: (key: { name?: string; shift?: boolean }) => ({
    name: key?.name ?? '',
    shift: !!key?.shift,
  }),
}));
vi.mock('./help-content.js', () => {
  const lines = () =>
    new Array(mocks.state.helpLineCount).fill({ type: 'blank' });
  return {
    computeHelpBodyRows: (height: number) => Math.max(1, height - 6),
    HELP_TABS: [
      { tab: 'general', label: 'general' },
      { tab: 'commands', label: 'commands' },
      { tab: 'custom-commands', label: 'custom-commands' },
    ],
    buildHelpCommandsLines: lines,
    buildHelpCustomCommandLines: lines,
    helpCommandWindowRows: (bodyRows: number) =>
      Math.max(1, Math.min(18, bodyRows - 4)),
    helpScrollMax: (built: readonly unknown[], windowRows: number) =>
      Math.max(0, built.length - windowRows),
  };
});
vi.mock('./dialog-data.js', () => ({
  buildPermissionsData: () => ({
    rules: [],
    directories: [],
    initialDirectories: [],
  }),
  addPermissionRule: vi.fn(),
  deletePermissionRule: vi.fn(),
  addWorkspaceDirectory: vi.fn(),
  removeWorkspaceDirectory: vi.fn(),
  buildMcpServers: () => [],
  enrichMcpOAuthState: async () => [],
  applyMcpServerAction: vi.fn(async () => ({ message: null, changed: false })),
  getMcpServerTools: () => [],
  getMcpServerResources: () => [],
  buildExtensionRows: () => [],
  applyExtensionToggle: async () => {},
  applyExtensionFavorite: () => {},
  applyExtensionUninstall: async () => {},
  applyExtensionScopeChange: async () => {},
  applyExtensionUpdate: vi.fn(async () => {}),
  applyExtensionUpdateCheck: vi.fn(async () => null),
  buildModelEntries: () => [],
  computeModelDialogInitialKey: () => undefined,
  applyModelSelection: vi.fn(async () => ({ ok: true as const })),
  applyThemeSelection: vi.fn(() => ({ applied: undefined, error: undefined })),
}));

// 【補足】以下、全ダイアログコンポーネントを stub(名前) に置き換える。名前はテストで
// screen.getByText(名前) や mocks.state.dialogProps[名前] として参照される。
vi.mock('./help-overlay.js', () => ({ HelpOverlay: mocks.stub('help') }));
vi.mock('./dialogs-theme.js', () => ({
  OpenTuiThemeDialog: mocks.stub('theme'),
}));
vi.mock('./dialogs-settings.js', () => ({
  OpenTuiSettingsDialog: mocks.stub('settings'),
}));
vi.mock('./dialogs-model.js', () => ({
  OpenTuiModelDialog: mocks.stub('model'),
}));
vi.mock('./dialogs-extensions.js', () => ({
  OpenTuiExtensionsDialog: mocks.stub('extensions_manage'),
}));
vi.mock('./dialogs-mcp.js', () => ({ OpenTuiMcpDialog: mocks.stub('mcp') }));
vi.mock('./dialogs-permissions.js', () => ({
  OpenTuiPermissionsDialog: mocks.stub('permissions'),
}));
vi.mock('./dialogs-auth.js', () => ({
  OpenTuiAuthDialog: mocks.stub('auth'),
}));
vi.mock('./dialogs-arena.js', () => ({
  OpenTuiArenaDialog: mocks.stub('arena'),
}));
vi.mock('./dialogs-memory-status.js', () => ({
  OpenTuiMemoryDialog: mocks.stub('memory'),
}));
vi.mock('./dialogs-statusline.js', () => ({
  OpenTuiStatusLineDialog: mocks.stub('statusline'),
}));
vi.mock('./dialogs-modes.js', () => ({
  OpenTuiApprovalModeDialog: mocks.stub('approval-mode'),
  OpenTuiEffortDialog: mocks.stub('effort'),
  OpenTuiOutputStyleDialog: mocks.stub('output-style'),
}));
vi.mock('./dialogs-stats-skills.js', () => ({
  OpenTuiStatsDialog: mocks.stub('stats'),
  OpenTuiSkillsDialog: mocks.stub('skills_manage'),
}));
vi.mock('./dialogs-hooks.js', () => ({
  OpenTuiHooksDialog: mocks.stub('hooks'),
}));
vi.mock('./session-rewind.js', () => ({
  OpentuiRewindSelector: mocks.stub('rewind'),
}));
vi.mock('./dialogs-misc.js', () => ({
  OpenTuiDeleteDialog: mocks.stub('delete'),
  OpenTuiDiffDialog: mocks.stub('diff'),
  OpenTuiEditorDialog: mocks.stub('editor'),
  OpenTuiResumeDialog: mocks.stub('resume'),
  OpenTuiSubagentCreateDialog: mocks.stub('subagent_create'),
  OpenTuiSubagentListDialog: mocks.stub('subagent_list'),
  OpenTuiTrustDialog: mocks.stub('trust'),
}));

// 【補足】マウントに渡す偽の Config / LoadedSettings / OpenTuiAppHost。テストは「渡したこの同じ
// オブジェクトがダイアログに届いたか」を同一性で確認するため、定数として共有する。
// recordSlashCommand はチャット記録（ChatRecordingService）への書き込み、addItem は履歴追加の監視用。
const mockGetHookSystem = vi.fn<Config['getHookSystem']>();
const recordSlashCommand = vi.fn();
const CONFIG = {
  getTargetDir: () => '/owned/workspace',
  getSessionId: () => 'owned-session',
  getExtensionManager: () => undefined,
  getModel: () => 'fake-model',
  getFileCheckpointingEnabled: () => true,
  getHookSystem: mockGetHookSystem,
  getChatRecordingService: () => ({ recordSlashCommand }),
} as unknown as Config;
const SETTINGS = { merged: {} } as unknown as LoadedSettings;
const addItem = vi.fn();
const HOST = {
  handleResume: async () => {},
  addItem,
} as unknown as OpenTuiAppHost;

// 【補足】指定のダイアログ要求で OpenTuiDialogMount を描画するヘルパー。通知（notify）・閉じる（onClose）・
// 入力欄への挿入（fillInput）などのコールバックや領域の高さは、テストごとに overrides で差し替えられる。
function mount(
  request: OpenTuiDialogRequest,
  overrides: {
    notify?: (text: string) => void;
    onClose?: () => void;
    fillInput?: (text: string) => void;
    onSelectSetting?: (name: string, scope: unknown) => void;
    onRestartRequest?: () => void;
    availableTerminalHeight?: number;
  } = {},
) {
  return render(
    <OpenTuiDialogMount
      request={request}
      host={HOST}
      config={CONFIG}
      settings={SETTINGS}
      commands={[]}
      onClose={overrides.onClose ?? (() => {})}
      notify={overrides.notify ?? (() => {})}
      fillInput={overrides.fillInput}
      onSelectSetting={overrides.onSelectSetting}
      onRestartRequest={overrides.onRestartRequest}
      availableTerminalHeight={overrides.availableTerminalHeight ?? 35}
    />,
  );
}

// A callback the mount handed to a stubbed dialog.
// マウントがスタブ化したダイアログに渡したコールバックを取り出す。関数でなければその場でテスト失敗にする。
// 【補足】テストはこれを直接呼んで「ユーザーがダイアログで操作した」状況を再現する。
function dialogProp(dialog: string, key: string): (...args: unknown[]) => void {
  const value = mocks.state.dialogProps[dialog]?.[key];
  expect(value, `${dialog} received no '${key}' prop`).toBeInstanceOf(Function);
  return value as (...args: unknown[]) => void;
}

/** What the mount handed the stubbed help overlay on its last render. （直近の描画でマウントがスタブのヘルプ表示に渡した props） */
function helpOverlay(): {
  tab: string;
  scroll: number;
  width: number;
  bodyRows: number;
} {
  return mocks.state.dialogProps['help']! as unknown as {
    tab: string;
    scroll: number;
    width: number;
    bodyRows: number;
  };
}

// Every OpenTuiDialogRequest kind the mount must route, with the exact object a
// dispatcher would produce.
// マウントが振り分けなければならない OpenTuiDialogRequest の全種別と、ディスパッチャーが実際に
// 生成するのと同じ要求オブジェクト。[期待するスタブ名, 要求] の組。
const REQUESTS: Array<[string, OpenTuiDialogRequest]> = [
  ['help', { dialog: 'help' }],
  ['theme', { dialog: 'theme' }],
  ['editor', { dialog: 'editor' }],
  ['settings', { dialog: 'settings' }],
  ['statusline', { dialog: 'statusline' }],
  ['memory', { dialog: 'memory' }],
  ['auth', { dialog: 'auth' }],
  ['trust', { dialog: 'trust' }],
  ['permissions', { dialog: 'permissions' }],
  ['approval-mode', { dialog: 'approval-mode' }],
  ['effort', { dialog: 'effort' }],
  ['output-style', { dialog: 'output-style' }],
  ['delete', { dialog: 'delete' }],
  ['resume', { dialog: 'resume' }],
  ['extensions_manage', { dialog: 'extensions_manage' }],
  ['hooks', { dialog: 'hooks' }],
  ['mcp', { dialog: 'mcp' }],
  ['rewind', { dialog: 'rewind' }],
  ['diff', { dialog: 'diff' }],
  ['stats', { dialog: 'stats' }],
  ['arena', { dialog: 'arena', mode: 'start' }],
  ['subagent_create', { dialog: 'subagent_create' }],
  ['subagent_list', { dialog: 'subagent_list' }],
  ['skills_manage', { dialog: 'skills_manage' }],
  ['model', { dialog: 'model', mode: 'primary' }],
];

describe('OpenTuiDialogMount routing', () => {
  // 【補足】認証ダイアログでサブスクリプションのログインに成功した通知は、表示種別
  // （presentation: 'subscription-success'）付きで履歴に追加される（専用の見た目で表示するため）。
  it('preserves subscription success metadata in history', () => {
    const ui = mount({ dialog: 'auth' });
    dialogProp('auth', 'notify')('new member login', 'subscription-success');
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'new member login',
        presentation: 'subscription-success',
      }),
      expect.any(Number),
    );
    ui.unmount();
  });
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.dialogProps = {};
    mocks.state.helpLineCount = 0;
    vi.clearAllMocks();
    mockGetHookSystem.mockReset();
  });

  // 【補足】拡張機能ダイアログで「更新確認」を実行すると、applyExtensionUpdateCheck の結果状態が
  // コールバックの戻り値になり、ダイアログの status（error なら error、それ以外は info）と
  // busy=false（処理中表示の解除）に反映されることを、4 つの状態すべてで確認する。
  // act() は React の状態更新を確定させてから検査するためのラッパー。
  it.each([
    'update-available',
    'up-to-date',
    'not-updatable',
    'error',
  ] as const)('returns the extension update check state: %s', async (state) => {
    const message = `Update check result: ${state}`;
    vi.mocked(applyExtensionUpdateCheck).mockResolvedValueOnce({
      message,
      state,
    });
    mount({ dialog: 'extensions_manage' });
    let result: unknown;
    await act(async () => {
      result = await dialogProp('extensions_manage', 'onDetailAction')(
        { key: 'owned-extension' },
        'mark-update',
      );
    });
    expect(applyExtensionUpdateCheck).toHaveBeenCalledWith(
      CONFIG,
      'owned-extension',
    );
    expect(result).toBe(state);
    expect(mocks.state.dialogProps['extensions_manage']['status']).toEqual({
      type: state === 'error' ? 'error' : 'info',
      text: message,
    });
    expect(mocks.state.dialogProps['extensions_manage']['busy']).toBe(false);
  });

  // 【補足】拡張機能の「更新」実行後、実際に変更があれば 'up-to-date' を返し、失敗なら undefined。
  // どちらの場合も busy を解除し、結果メッセージを status に出す（処理中のまま固まらないこと）。
  it.each([true, false])(
    'settles an extension update with changed=%s',
    async (changed) => {
      vi.mocked(applyExtensionUpdate).mockResolvedValueOnce({
        message: 'Update result',
        changed,
        level: changed ? 'success' : 'error',
      });
      mount({ dialog: 'extensions_manage' });
      let state: unknown;
      await act(async () => {
        state = await dialogProp('extensions_manage', 'onDetailAction')(
          { key: 'owned-extension' },
          'update',
        );
      });
      expect(applyExtensionUpdate).toHaveBeenCalledWith(
        CONFIG,
        'owned-extension',
      );
      expect(state).toBe(changed ? 'up-to-date' : undefined);
      expect(mocks.state.dialogProps['extensions_manage']['busy']).toBe(false);
      expect(mocks.state.dialogProps['extensions_manage']['status']).toEqual({
        type: changed ? 'success' : 'error',
        text: 'Update result',
      });
    },
  );

  it('binds Memory actions to the actual selected Config/settings host', () => {
    mount({ dialog: 'memory' });
    expect(mocks.state.dialogProps['memory']).toMatchObject({
      config: CONFIG,
      settings: SETTINGS,
      host: HOST,
    });
  });

  // 【補足】25 種類すべてが対応するスタブ（=ダイアログ）に振り分けられることを確認する。
  // 件数も固定しているので、種別を追加したらこのテストの更新も必要になる。
  it('routes every dialog request to its own component', () => {
    expect(REQUESTS).toHaveLength(25);
    for (const [expected, request] of REQUESTS) {
      const { unmount } = mount(request);
      expect(screen.getByText(expected)).toBeTruthy();
      unmount();
    }
  });

  it('hands the region height to the approval-mode dialog, as it does for theme/settings/model', () => {
    // The approval-mode dialog windows its list from this budget; without the
    // forwarding its five rows never window and overflow the region.
    // 承認モードダイアログはこの高さの予算から一覧の表示窓（ウィンドウ）を決める。転送が無いと
    // 5 行の一覧が窓に収まらず、表示領域からはみ出してしまう。
    mount(
      { dialog: 'approval-mode' },
      { notify: () => {}, availableTerminalHeight: 20 },
    );
    expect(
      mocks.state.dialogProps['approval-mode']?.['availableTerminalHeight'],
    ).toBe(20);
  });

  it('hands the region height to the settings dialog, which windows its list from it', () => {
    // The settings list windows to the region it is handed; without the
    // forwarding it silently reverts to the flat eight-row window and
    // overpaints the frame on a short terminal.
    // 設定一覧は渡された領域の高さに合わせて表示窓を作る。転送が無いと黙って固定の 8 行の窓に戻り、
    // 低い端末では枠の外まで描画してしまう。
    mount({ dialog: 'settings' }, { availableTerminalHeight: 20 });
    expect(
      mocks.state.dialogProps['settings']?.['availableTerminalHeight'],
    ).toBe(20);
  });

  // 【補足】再起動が必要な設定を変えたときの再起動要求は、アプリシェル側（onRestartRequest）へ転送する。
  it('forwards settings restart requests to the shell owner', () => {
    const onRestartRequest = vi.fn();
    mount({ dialog: 'settings' }, { onRestartRequest });

    dialogProp('settings', 'onRestartRequest')();

    expect(onRestartRequest).toHaveBeenCalledOnce();
  });

  it('hands the region height to every region-mounted dialog leg', () => {
    // The budget is a property of the region, not of the legs that window:
    // the legs that window a list size themselves from it (the permission
    // rule and directory lists, the delete/resume session picker, the diff
    // and subagents scrollboxes, the hooks and extension lists, the MCP tool
    // and resource lists, the arena pickers, the theme/effort/output-style
    // lists) and the rest ignore it. A leg left unforwarded renders
    // content-height inside the fixed, clipped region, where the clip takes
    // rows the keys still commit.
    // 高さの予算は（一覧を窓表示するダイアログの性質ではなく）表示領域の性質である。一覧を窓表示する
    // ダイアログ（権限ルール・ディレクトリ一覧、削除/再開のセッション選択、diff とサブエージェントの
    // スクロール領域、hooks と拡張機能の一覧、MCP のツール・リソース一覧、arena の選択、
    // theme/effort/output-style の一覧）はこれで自分の大きさを決め、それ以外は無視する。
    // 転送し忘れたダイアログは、固定サイズで切り取られる領域の中で内容の高さのまま描画され、
    // 切り取られて見えない行をキー操作では選べてしまう。
    for (const [dialog, request] of REQUESTS) {
      // The help overlay's budget arrives as its derived bodyRows.
      // ヘルプ表示だけは、予算が派生値の bodyRows として渡されるので対象外。
      if (dialog === 'help') continue;
      const { unmount } = mount(request, { availableTerminalHeight: 23 });
      expect(
        mocks.state.dialogProps[dialog]?.['availableTerminalHeight'],
        `mount did not forward the region budget to ${dialog}`,
      ).toBe(23);
      unmount();
    }
  });

  it.each([true, false])(
    // 【補足】フックシステムが有効なときだけ「再読み込みにはメニューを開き直す/一部は再起動が必要」の注意書きを出す。
    'gates the hooks reload notice on hook system availability: %s',
    (available) => {
      mockGetHookSystem.mockReturnValue(
        available ? ({} as ReturnType<Config['getHookSystem']>) : undefined,
      );

      mount({ dialog: 'hooks' });

      expect(mocks.state.dialogProps['hooks']?.['notice']).toBe(
        available
          ? 'Reopen this menu to reload hook definitions.\nHook controls and HTTP security settings require a restart.'
          : undefined,
      );
    },
  );

  it('persists working-directory changes made in the permissions dialog', () => {
    mount({ dialog: 'permissions' });
    // The dialog clears its input and returns to the list right after these
    // run, so an unwired callback would look like a completed change.
    // ダイアログはこれらの実行直後に入力をクリアして一覧に戻るので、配線されていないコールバックでも
    // 変更が完了したように見えてしまう。だから永続化関数が実際に呼ばれたかを確認する。
    dialogProp('permissions', 'onAddDirectory')('/abs/extra');
    expect(addWorkspaceDirectory).toHaveBeenCalledWith(
      CONFIG,
      SETTINGS,
      '/abs/extra',
    );
    dialogProp('permissions', 'onRemoveDirectory')('/abs/extra');
    expect(removeWorkspaceDirectory).toHaveBeenCalledWith(
      CONFIG,
      SETTINGS,
      '/abs/extra',
    );
  });

  // 【補足】設定一覧で「別ダイアログを開く行」（ui.theme など）を選んだが、onSelectSetting が渡されていない
  // （シェルが対応していない）場合は、黙って無視せず通知で知らせる。
  it('reports a settings row whose sub-dialog the shell does not mount', () => {
    const notices: string[] = [];
    mount({ dialog: 'settings' }, { notify: (text) => notices.push(text) });
    dialogProp('settings', 'onSelect')('ui.theme', undefined);
    expect(notices).toEqual([
      "'ui.theme' opens a dialog this shell does not mount.",
    ]);
  });

  it('hands a settings sub-dialog row to the owner without closing (U-9)', () => {
    // The owner replaces the dialog request; a close here would clobber it.
    // 持ち主（アプリシェル）がダイアログ要求を差し替えるので、ここで閉じてしまうとその差し替えを潰してしまう。
    const onSelectSetting = vi.fn();
    const onClose = vi.fn();
    mount({ dialog: 'settings' }, { onSelectSetting, onClose });
    dialogProp('settings', 'onSelect')('ui.theme', 'user');
    expect(onSelectSetting).toHaveBeenCalledWith('ui.theme', 'user');
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】arena（複数モデルを競わせる機能）の開始ダイアログで選んだ内容は、/arena start コマンドとして
  // 入力欄に挿入される（fillInput）。fillInput が無ければ、選択が消えることを通知で知らせる。
  it('sends the arena start command through the composer owner', () => {
    const fillInput = vi.fn();
    mount({ dialog: 'arena', mode: 'start' }, { fillInput });
    dialogProp('arena', 'onFillInput')('/arena start --models a:b ');
    expect(fillInput).toHaveBeenCalledWith('/arena start --models a:b ');
  });

  it('reports an arena start when no composer owner is wired', () => {
    const notices: string[] = [];
    // The picker closes right after this callback, so without a report the
    // user's model selection would vanish with it.
    // 選択画面はこのコールバックの直後に閉じるので、報告が無いとユーザーのモデル選択が黙って消えてしまう。
    mount(
      { dialog: 'arena', mode: 'start' },
      { notify: (t) => notices.push(t) },
    );
    dialogProp('arena', 'onFillInput')('/arena start --models a:b ');
    expect(notices).toEqual([
      'The composer is not wired, so the arena command is lost.',
    ]);
  });

  it('drives help tab cycling and scrolling through its own keyboard handler', () => {
    // 23 lines over the 18-row window leave five offsets that actually move it.
    // 23 行の内容を 18 行の窓で表示するので、実際にスクロールできる位置は 5 つ（最大オフセット 5）。
    mocks.state.helpLineCount = 23;
    mount({ dialog: 'help' }, { availableTerminalHeight: 31 });
    expect(mocks.state.keyboardHandlers.length).toBeGreaterThan(0);
    const send = (name: string, shift = false) => {
      act(() => {
        for (const handler of mocks.state.keyboardHandlers)
          handler({ name, shift });
      });
    };
    const overlay = helpOverlay;

    // The overlay gets the popup area, not the raw terminal: the 120 columns
    // this renderer reports cap at 100, the width ink hands its Help dialog.
    // ヘルプ表示に渡すのは端末全体ではなくポップアップ領域。このレンダラーが報告する 120 桁は、
    // ink がヘルプダイアログに渡す幅である 100 桁に制限される。
    expect(overlay().width).toBe(100);
    expect(overlay().bodyRows).toBe(25);
    expect(overlay().tab).toBe('general');
    // The general tab has no scrollable window, so the arrow keys are inert.
    // general タブにはスクロールする窓が無いので、矢印キーは何もしない。
    send('down');
    expect(overlay().scroll).toBe(0);

    send('tab');
    expect(overlay().tab).toBe('commands');
    send('down');
    expect(overlay().scroll).toBe(1);
    // Paging clamps to the offsets that still move the window — an unclamped
    // offset leaves the opposite key inert until it climbs back down to one.
    // ページ送りは、実際に窓が動くオフセットの範囲に丸める（clamp）。丸めないと、逆方向のキーを
    // 押しても有効な位置まで戻るまで何も起きない「空振り」状態になる。
    send('pagedown');
    expect(overlay().scroll).toBe(5);
    send('pageup');
    expect(overlay().scroll).toBe(0);

    // The hint under the body promises Shift+Tab goes back.
    // 本文の下のヒントは「Shift+Tab で戻る」と案内しているので、そのとおり逆順に巡回する（先頭から末尾へ回り込む）。
    send('tab', true);
    expect(overlay().tab).toBe('general');
    send('tab', true);
    expect(overlay().tab).toBe('custom-commands');
  });

  it('pages the help command list by the window a short terminal leaves', () => {
    // The same 23 lines, but a 24-row region budgets 18 body rows and the tab
    // chrome claims four of them: the window narrows to 14, so a page covers 14
    // lines and stops at nine rather than the five offsets a roomy terminal has.
    // 同じ 23 行でも、24 行の領域では本文に 18 行が割り当てられ、そのうち 4 行をタブの装飾が使う。
    // 窓は 14 行に狭まるので、1 ページは 14 行分で、広い端末での 5 ではなく 9 で止まる（23 - 14 = 9）。
    mocks.state.helpLineCount = 23;
    mount({ dialog: 'help' }, { availableTerminalHeight: 24 });
    const send = (name: string) => {
      act(() => {
        for (const handler of mocks.state.keyboardHandlers)
          handler({ name, shift: false });
      });
    };

    expect(helpOverlay().bodyRows).toBe(18);
    send('tab');
    expect(helpOverlay().tab).toBe('commands');
    send('pagedown');
    expect(helpOverlay().scroll).toBe(9);
    send('pageup');
    expect(helpOverlay().scroll).toBe(0);
  });

  it('budgets the help overlay from the region, not the raw terminal height', () => {
    // The overlay renders inside the popup region, whose budget already accounts
    // for the banner, the status bar and the composer — none of them occupied
    // while it is open. Deriving the body from the raw terminal height instead
    // leaves those rows unused inside the region and windows the command list
    // short of ink's fixed 18.
    // ヘルプ表示はポップアップ領域の中に描画され、その予算は既にバナー・ステータスバー・入力欄の分を
    // 差し引いてある（ヘルプ表示中はそれらは画面を占有しない）。端末全体の高さから本文の高さを
    // 求めてしまうと、領域内の行が使われず余り、コマンド一覧の窓も ink の固定値 18 より短くなる。
    mocks.state.helpLineCount = 23;
    mount({ dialog: 'help' }, { availableTerminalHeight: 19 });
    expect(helpOverlay().bodyRows).toBe(13);
  });

  it('closes the help overlay on escape', () => {
    const onClose = vi.fn();
    render(
      <OpenTuiDialogMount
        request={{ dialog: 'help' }}
        host={HOST}
        config={CONFIG}
        settings={SETTINGS}
        commands={[]}
        onClose={onClose}
        notify={() => {}}
        availableTerminalHeight={19}
      />,
    );
    act(() => {
      for (const handler of mocks.state.keyboardHandlers)
        handler({ name: 'escape' });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】ここから /model ダイアログ。何も選ばず閉じると「Kept model as ...（モデルを維持）」の行を
  // 履歴に 1 回だけ書き、チャット記録にも残す（Escape が 2 回届いても二重に書かない）。
  it('writes the kept-model row once when Escape arrives twice', () => {
    const onClose = vi.fn();
    mount({ dialog: 'model', mode: 'primary' }, { onClose });
    const close = dialogProp('model', 'onClose');
    close();
    close();
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(addItem.mock.calls[0]![0]).toMatchObject({
      text: expect.stringContaining('Kept model as'),
    });
    // ink ModelDialog records the row it adds, so a resumed session replays it.
    // ink の ModelDialog は追加した行をチャット記録にも残すので、再開したセッションでも再生される。
    expect(recordSlashCommand).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'info', text: expect.stringContaining('Kept model as') },
      ],
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】モデル選択の適用（applyModelSelection、非同期）が終わる前に閉じる操作が来ても、
  // 「維持」行は書かず、適用完了を待って「Model set to ...」を書いてから閉じる。
  // settle は外から Promise を解決するための関数（テストで完了タイミングを制御する手法）。
  it('holds the kept-model row while a pick is still being applied', async () => {
    let settle!: (outcome: { ok: true; message?: string }) => void;
    vi.mocked(applyModelSelection).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    const onClose = vi.fn();
    mount({ dialog: 'model', mode: 'primary' }, { onClose });
    dialogProp('model', 'onSelect')('fake-model');
    dialogProp('model', 'onClose')();
    expect(addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      settle({ ok: true, message: 'Model set to fake-model' });
    });
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [{ type: 'info', text: 'Model set to fake-model' }],
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores a repeat pick while one is applying and after it lands', async () => {
    let settle!: (outcome: { ok: true; message?: string }) => void;
    vi.mocked(applyModelSelection).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    // A spy never unmounts the dialog, so the post-commit pick below is the one
    // route that reaches the committed half of the guard.
    // スパイ（vi.fn の onClose）はダイアログを実際にはアンマウントしないので、下の「確定後の選択」が
    // 二重実行防止ガードの「確定済み」側の分岐に到達できる唯一の経路になる。
    // 【補足】適用中の再選択も、適用完了後の再選択も無視されること（適用は 1 回だけ）を確認する。
    const onClose = vi.fn();
    mount({ dialog: 'model', mode: 'primary' }, { onClose });
    const select = dialogProp('model', 'onSelect');
    select('fake-model');
    select('fake-model');
    expect(applyModelSelection).toHaveBeenCalledTimes(1);

    await act(async () => {
      settle({ ok: true, message: 'Model set to fake-model' });
    });
    select('fake-model');
    expect(applyModelSelection).toHaveBeenCalledTimes(1);
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('records nothing for a pick that fails to apply', async () => {
    vi.mocked(applyModelSelection).mockImplementationOnce(async () => ({
      ok: false,
      error: 'Selected model is unavailable.',
    }));
    const onClose = vi.fn();
    mount({ dialog: 'model', mode: 'primary' }, { onClose });
    dialogProp('model', 'onSelect')('fake-model');
    await act(async () => {});
    // ink keeps the dialog open with the error: a row here would let a resume
    // replay a switch that never landed.
    // ink はエラーを表示したままダイアログを開いておく。ここで行を書くと、実際には成功していない
    // モデル切替をセッション再開時に再生してしまう。
    expect(addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  // ink's split, ported: the outcomes it writes to the transcript must survive
  // the dialog closing, and the commands it records must replay on resume.
  // ink の役割分担をそのまま移植したもの。ink がトランスクリプトに書く結果はダイアログを閉じても残り、
  // ink が記録するコマンドはセッション再開時に再生されなければならない。
  // 【補足】各要素は { 要求, notify に渡す引数, 記録されるべきコマンド（記録しないなら null）, 行の種類 }。
  const persistedOutcomes: Array<{
    request: OpenTuiDialogRequest;
    args: string[];
    rawCommand: string | null;
    type: string;
  }> = [
    {
      request: { dialog: 'editor' },
      args: ['Editor set to vim.'],
      rawCommand: '/editor',
      type: 'info',
    },
    {
      request: { dialog: 'effort' },
      args: ['Reasoning effort: high (requested; clamped per model).'],
      rawCommand: '/effort',
      type: 'info',
    },
    {
      request: { dialog: 'output-style' },
      args: ['Failed to set "general.outputStyle": disk full', 'error'],
      rawCommand: '/output-style',
      type: 'error',
    },
    {
      // /delete is in SLASH_COMMANDS_SKIP_RECORDING: added, not recorded.
      // /delete は SLASH_COMMANDS_SKIP_RECORDING に含まれるので、履歴には追加するが記録はしない。
      request: { dialog: 'delete' },
      args: ['Failed to delete session.', 'error'],
      rawCommand: null,
      type: 'error',
    },
    {
      request: { dialog: 'auth', openedViaCommand: true },
      args: ['Authenticated with Qwen OAuth.'],
      rawCommand: '/auth',
      type: 'info',
    },
    {
      // The boot auth-error open is not a command, so ink records nothing.
      // 起動時の認証エラーで開いた場合はコマンドによるものではないので、ink は何も記録しない。
      request: { dialog: 'auth', initialError: 'Token expired.' },
      args: ['Authenticated with Qwen OAuth.'],
      rawCommand: null,
      type: 'info',
    },
    {
      request: { dialog: 'arena', mode: 'select' },
      args: ['Arena session started.'],
      rawCommand: '/arena select',
      type: 'info',
    },
    {
      request: { dialog: 'arena', mode: 'stop' },
      args: ['No arena session is running.', 'error'],
      rawCommand: '/arena stop',
      type: 'error',
    },
  ];

  // 【補足】テスト名の %# は it.each の行番号、$request.dialog はオブジェクトのプロパティ値に置き換わる。
  it.each(persistedOutcomes)(
    '%# writes the outcome ink persists for $request.dialog',
    ({ request, args, rawCommand, type }) => {
      mount(request);
      dialogProp(request.dialog, 'notify')(...args);

      const text = args[0]!;
      expect(addItem).toHaveBeenCalledTimes(1);
      expect(addItem.mock.calls[0]![0]).toEqual({ type, text });
      if (rawCommand) {
        expect(recordSlashCommand).toHaveBeenCalledWith({
          phase: 'result',
          rawCommand,
          outputHistoryItems: [{ type, text }],
        });
      } else {
        expect(recordSlashCommand).not.toHaveBeenCalled();
      }
    },
  );

  it('keeps the theme, mcp and arena-start outcomes off the transcript', async () => {
    const notices: string[] = [];
    const notify = (text: string) => notices.push(text);

    // ink reports these inside the dialog or through addItem-free paths, so a
    // transcript row here would outlive state the user can still change.
    // ink はこれらをダイアログ内か addItem を使わない経路で報告する。ここでトランスクリプトに行を書くと、
    // ユーザーがまだ変更できる状態についての記録が残り続けてしまう。
    // 【補足】そのため theme / mcp / arena 開始の結果は notify（一時的な通知枠）にだけ出ることを確認する。
    vi.mocked(applyThemeSelection).mockReturnValueOnce({
      applied: 'Ayu',
      error: undefined,
    });
    const theme = mount({ dialog: 'theme' }, { notify });
    dialogProp('theme', 'onSelect')('Ayu', 'user');
    theme.unmount();

    vi.mocked(applyMcpServerAction).mockResolvedValueOnce({
      message: 'Auth started.',
      changed: false,
    });
    const mcp = mount({ dialog: 'mcp' }, { notify });
    await act(async () => {
      dialogProp('mcp', 'onServerAction')({ name: 'srv' }, 'auth');
    });
    mcp.unmount();

    const arena = mount({ dialog: 'arena', mode: 'start' }, { notify });
    dialogProp('arena', 'notify')('The arena session is already running.');
    arena.unmount();

    expect(notices).toEqual([
      'Theme set to Ayu.',
      'Auth started.',
      'The arena session is already running.',
    ]);
    expect(addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
  });

  it.each([true, undefined])(
    'passes the auth command origin %s to the dialog',
    (openedViaCommand) => {
      mount({ dialog: 'auth', openedViaCommand });
      expect(mocks.state.dialogProps['auth']?.['openedViaCommand']).toBe(
        openedViaCommand,
      );
    },
  );

  // 【補足】型を無理やりキャストして未知の種別を渡すと、never の default 分岐で例外になることを確認する
  // （黙って何も表示しないより、早く気付ける）。
  it('throws for an unhandled dialog kind', () => {
    const bad = { dialog: 'nope' } as unknown as OpenTuiDialogRequest;
    expect(() => mount(bad)).toThrow(/Unhandled OpenTUI dialog request/);
  });
});

// 【補足】拡張機能カタログの再読み込み（refresh）の寿命管理テスト。ExtensionRefreshState は
// 「再読み込みが必要か」「再読み込み中か」を複数の画面で共有する状態オブジェクト。
// ダイアログ（再読み込みの持ち主 owner）が途中でアンマウントされたり作業ディレクトリ（cwd）が
// 変わったりして無効になったとき、共有状態が「再読み込み中」のまま固まらないこと、
// 古い持ち主の遅れて届いた失敗が後継の再読み込みを横取りして終了させないことを検証する。
describe('extension catalog shared refresh lifecycle', () => {
  // 【補足】外から resolve/reject できる Promise を作る。非同期処理の完了タイミングをテストで操るため。
  function heldRefresh() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  // 【補足】拡張機能ダイアログを実際の ExtensionRefreshState 付きでマウントし、操作用の関数をまとめて返す。
  //   - reload(): ダイアログに渡された catalog.reload を取り出す（まだ現在の持ち主であることも確認）
  //   - replace(kind): 持ち主を作り直す（unmount → 再マウント、または cwd 変更で再描画）
  //   - invalidate(kind): 持ち主を無効化するだけ（後継は作らない）
  // needed / content は、再読み込みが必要になった／内容が変わったイベントの受信を監視するスパイ。
  function refreshOwnerHarness() {
    const state = new ExtensionRefreshState();
    const needed = vi.fn();
    const content = vi.fn();
    state.on(AppEvent.ExtensionRefreshNeeded, needed);
    state.on(AppEvent.ExtensionContentChanged, content);
    let cwd = '/owned/refresh-a';
    const refreshCache = vi.fn<() => Promise<void>>();
    const refreshTools = vi.fn(async () => {});
    const manager = { refreshCache, refreshTools };
    const config = {
      ...CONFIG,
      getTargetDir: () => cwd,
      getExtensionManager: () => manager,
      isSafeMode: () => false,
      getActiveExtensions: () => [],
    } as unknown as Config;
    const reloadCommands = vi.fn(async () => {});
    const host = { ...HOST, reloadCommands } as unknown as OpenTuiAppHost;
    const request: OpenTuiDialogRequest = { dialog: 'extensions_manage' };
    const element = () => (
      <OpenTuiDialogMount
        request={request}
        host={host}
        config={config}
        settings={SETTINGS}
        commands={[]}
        extensionRefreshState={state}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={35}
      />
    );
    const view = render(element());
    const reload = () => {
      const catalog = mocks.state.dialogProps['extensions_manage'][
        'catalog'
      ] as {
        reload: () => Promise<void>;
        isCurrent: () => boolean;
      };
      expect(catalog.isCurrent()).toBe(true);
      return catalog.reload;
    };
    const replace = (kind: 'unmount' | 'cwd') => {
      if (kind === 'unmount') {
        view.unmount();
        return render(element());
      }
      cwd = '/owned/refresh-b';
      view.rerender(element());
      return view;
    };
    return {
      state,
      needed,
      content,
      refreshCache,
      refreshTools,
      reloadCommands,
      view,
      reload,
      replace,
      invalidate: (kind: 'unmount' | 'cwd') => {
        if (kind === 'unmount') view.unmount();
        else {
          cwd = '/owned/refresh-b';
          view.rerender(element());
        }
      },
    };
  }

  it.each(['unmount', 'cwd'] as const)(
    // 【補足】唯一の持ち主が再読み込み中に無効化された場合: 再読み込みはエラーで終わり、コマンド再読み込みは
    // 行わず、共有状態は「再読み込み中」を解除して「再読み込みが必要」に戻す（後で再実行できるように）。
    // その後のイベント通知も正常に届くことまで確認する。
    'settles shared refresh after the only reload owner is invalidated by %s',
    async (kind) => {
      const h = refreshOwnerHarness();
      const gate = heldRefresh();
      h.refreshCache.mockImplementationOnce(() => gate.promise);
      let settled!: Promise<unknown>;
      act(() => {
        settled = h
          .reload()()
          .then(
            () => null,
            (error: unknown) => error,
          );
      });
      expect(h.refreshCache).toHaveBeenCalledTimes(1);
      expect(h.state.isReloadInProgress()).toBe(true);
      act(() => h.invalidate(kind));
      await act(async () => {
        gate.resolve();
        await settled;
      });
      expect(await settled).toBeInstanceOf(Error);
      expect(h.reloadCommands).not.toHaveBeenCalled();
      expect(h.state.isReloadInProgress()).toBe(false);
      expect(h.state.needsExtensionRefresh()).toBe(true);
      expect(h.needed).toHaveBeenCalled();
      h.state.clearExtensionsChanged();
      expect(h.state.markExtensionContentChanged('later actual content')).toBe(
        true,
      );
      expect(h.content).toHaveBeenCalledWith('later actual content');
    },
  );

  it.each(['unmount', 'cwd'] as const)(
    // 【補足】古い持ち主の再読み込み（a）中に後継の持ち主が新しい再読み込み（b）を始めた場合:
    //   1. a が遅れて失敗しても、共有状態は「再読み込み中」のまま（b の進行中扱いを壊さない）
    //   2. a の失敗で「再読み込みが必要」イベントを余計に発火しない
    //   3. b が成功した時点で初めて再読み込み中を解除し、コマンドを 1 回だけ再読み込みする
    'does not let old owner late failure settle the successor reload after %s',
    async (kind) => {
      const h = refreshOwnerHarness();
      const a = heldRefresh();
      const b = heldRefresh();
      h.refreshCache
        .mockImplementationOnce(() => a.promise)
        .mockImplementationOnce(() => b.promise);
      let old!: Promise<unknown>;
      act(() => {
        old = h
          .reload()()
          .then(
            () => null,
            (error: unknown) => error,
          );
      });
      expect(h.state.isReloadInProgress()).toBe(true);
      let successor!: ReturnType<typeof render>;
      act(() => {
        successor = h.replace(kind);
      });
      let next!: Promise<void>;
      act(() => {
        next = h.reload()();
      });
      expect(h.refreshCache).toHaveBeenCalledTimes(2);
      expect(h.state.isReloadInProgress()).toBe(true);
      const neededBeforeOldFailure = h.needed.mock.calls.length;
      await act(async () => {
        a.reject(new Error('old refresh failure'));
        await old;
      });
      expect(await old).toBeInstanceOf(Error);
      expect(h.state.isReloadInProgress()).toBe(true);
      expect(h.needed).toHaveBeenCalledTimes(neededBeforeOldFailure);
      expect(h.reloadCommands).not.toHaveBeenCalled();
      await act(async () => {
        b.resolve();
        await next;
      });
      expect(h.state.isReloadInProgress()).toBe(false);
      expect(h.reloadCommands).toHaveBeenCalledTimes(1);
      expect(h.state.needsExtensionRefresh()).toBe(false);
      expect(h.state.markExtensionsChanged('new owner change')).toBe(true);
      expect(h.needed).toHaveBeenCalledTimes(neededBeforeOldFailure + 1);
      expect(h.needed).toHaveBeenLastCalledWith('new owner change');
      successor.unmount();
    },
  );
});
