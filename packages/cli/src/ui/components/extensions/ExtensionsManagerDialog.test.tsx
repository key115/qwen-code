/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { render } from 'ink-testing-library';
import { render as inkRender } from 'ink';
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { waitFor } from '@testing-library/react';
import { ExtensionsManagerDialog } from './ExtensionsManagerDialog.js';
import { EXTENSIONS_TABS } from './types.js';
import { UIStateContext } from '../../contexts/UIStateContext.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { ShellFocusContext } from '../../contexts/ShellFocusContext.js';
import { LoadedSettings } from '../../../config/settings.js';
import type { UIState } from '../../contexts/UIStateContext.js';
import type {
  Config,
  Extension,
  DiscoveredPlugin,
  ExtensionSource,
} from '@qwen-code/qwen-code-core';
import { mcpServerRequiresOAuth } from '@qwen-code/qwen-code-core';
import {
  ExtensionUpdateState,
  type ExtensionUpdateAction,
} from '../../state/extensions.js';

// 【補足】このファイルの役割:
// /extensions コマンドで開く拡張機能管理ダイアログ（ExtensionsManagerDialog.tsx）の
// 結合テスト。ダイアログは 3 つのタブで構成される:
// - Installed: インストール済み拡張と MCP サーバーの一覧（スコープ別グループ・お気に入り）
// - Discover: マーケットプレイスから見つかったプラグインの検索・インストール
// - Sources（画面上は Marketplaces）: マーケットプレイスの追加・詳細・再読み込み
// 拡張機能の実体を操作する ExtensionManager（packages/core）はモックオブジェクトに置き換え、
// stdin にキー入力（矢印・Enter・Esc・Tab 等の制御文字）を書き込んで画面遷移を操作し、
// lastFrame()（最後に描画された端末出力の文字列）を検証する。
// 先頭の `@vitest-environment jsdom` は @testing-library/react の waitFor を使うための指定。

// The Installed tab reads real user/workspace settings from disk when MCP
// servers exist; stub loadSettings to keep these tests hermetic.
//
// 日本語
// MCP サーバーがある場合、Installed タブは実際のユーザー/ワークスペース設定を
// ディスクから読み込む。テストを外部環境から独立（hermetic）に保つため loadSettings をスタブ化する。
// 【補足】importOriginal で本物のモジュールを読み込み、loadSettings だけを差し替える
// 「部分モック」。LoadedSettings クラスなど他のエクスポートは本物のまま使える。
vi.mock('../../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../config/settings.js')>();
  return {
    ...actual,
    loadSettings: vi.fn(() => ({
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    })),
  };
});

// 【補足】テスト用の Extension オブジェクトを作るファクトリー。
// git（github:user/<name>）からインストールされた v1.0.0 の拡張を表す。
// `as unknown as Extension` は、必要なフィールドだけ持つ値を型チェックを迂回して
// Extension 型として扱うための二段キャスト（Java の強制キャストに近いが実行時チェックは無い）。
const mockExtension = (name: string, isActive = true): Extension =>
  ({
    id: name,
    name,
    version: '1.0.0',
    path: `/home/user/.qwen/extensions/${name}`,
    isActive,
    installMetadata: { type: 'git', source: `github:user/${name}` },
    mcpServers: {},
    commands: [],
    skills: [],
    agents: [],
    resolvedSettings: [],
    config: {},
    contextFiles: [],
  }) as unknown as Extension;

// 【補足】createManager() に渡して、モック ExtensionManager が返すデータを
// テストごとに差し替えるためのオプション（すべて省略可）。
interface ManagerOverrides {
  extensions?: Extension[];
  discovered?: DiscoveredPlugin[];
  sources?: ExtensionSource[];
  favorites?: string[];
  scopes?: Record<string, string>;
}

// 【補足】ダイアログが呼ぶ ExtensionManager のメソッドをすべて vi.fn() で用意したモック。
// 読み取り系（getLoadedExtensions, getFavorites, discoverPlugins 等）は overrides の値を返し、
// 書き込み系（toggleFavorite, setMcpServerDisabled, updateExtension 等）は
// 呼び出し引数を toHaveBeenCalledWith で検証するために使う。
// 非同期メソッドは mockResolvedValue で解決済み Promise を返す。
const createManager = (o: ManagerOverrides = {}) => {
  const extensions = o.extensions ?? [];
  return {
    refreshCache: vi.fn().mockResolvedValue(undefined),
    getLoadedExtensions: vi.fn(() => extensions),
    getFavorites: vi.fn(() => o.favorites ?? []),
    getExtensionScopes: vi.fn(() => o.scopes ?? {}),
    isFavorite: vi.fn((name: string) => (o.favorites ?? []).includes(name)),
    getExtensionScope: vi.fn((name: string) => o.scopes?.[name] ?? 'user'),
    getSources: vi.fn(() => o.sources ?? []),
    discoverPlugins: vi.fn().mockResolvedValue(o.discovered ?? []),
    toggleFavorite: vi.fn(() => true),
    setExtensionScope: vi.fn(),
    getDisabledMcpServers: vi.fn(() => []),
    setMcpServerDisabled: vi.fn(),
    enableExtension: vi.fn().mockResolvedValue(undefined),
    disableExtension: vi.fn().mockResolvedValue(undefined),
    uninstallExtension: vi.fn().mockResolvedValue(undefined),
    checkForAllExtensionUpdates: vi.fn().mockResolvedValue(undefined),
    updateExtension: vi.fn().mockResolvedValue(undefined),
    addSource: vi.fn(),
    removeSource: vi.fn(() => true),
    loadSource: vi.fn().mockResolvedValue(null),
  };
};

// 【補足】ダイアログが参照する Config の最小限のモック。
// getExtensionManager() で上のモック manager を返し、getMcpServers() で
// テストごとの MCP サーバー設定を返す。レジストリ類は不要なので undefined。
const createConfig = (
  manager: ReturnType<typeof createManager>,
  overrides: { mcpServers?: Record<string, unknown> } = {},
): Config =>
  ({
    getExtensionManager: () => manager,
    getMcpServers: () => overrides.mcpServers ?? {},
    getToolRegistry: () => undefined,
    getPromptRegistry: () => undefined,
    getResourceRegistry: () => undefined,
    isMcpServerDisabled: () => false,
    getExcludedMcpServers: () => [],
    setExcludedMcpServers: vi.fn(),
  }) as unknown as Config;

const createUIState = (
  extensionsUpdateState = new Map<string, ExtensionUpdateState>(),
  dispatchExtensionStateUpdate: (
    action: ExtensionUpdateAction,
  ) => void = vi.fn(),
): UIState =>
  ({
    extensionsUpdateState,
    // The dialog reaches the app's update-state reducer through the command
    // context it already gets on the UI state (the same route ExtensionsList
    // uses to read the config).
    //
    // 日本語
    // ダイアログは、UI state に既に含まれているコマンドコンテキスト経由で
    // アプリ全体の更新状態 reducer に到達する（ExtensionsList が config を読むのと同じ経路）。
    // 【補足】dispatchExtensionStateUpdate を差し替え可能にしておくことで、
    // 更新完了時にアプリ全体の状態へ反映されるかを最後のテストで検証できる。
    commandContext: { ui: { dispatchExtensionStateUpdate } },
  }) as unknown as UIState;

const mockSettings = new LoadedSettings(
  { path: '', settings: {}, originalSettings: {} },
  { path: '', settings: {}, originalSettings: {} },
  { path: '', settings: {}, originalSettings: {} },
  { path: '', settings: {}, originalSettings: {} },
  true,
  new Set(),
);

// 【補足】ダイアログを必要な React Context（設定・シェルフォーカス・UI 状態・
// キー入力）で包んで ink-testing-library で描画する共通ヘルパー。
// 戻り値の stdin.write() でキー入力を送り、lastFrame() で画面を取得する。
const renderDialog = (
  config: Config,
  opts: {
    onClose?: () => void;
    initialTab?: (typeof EXTENSIONS_TABS)[keyof typeof EXTENSIONS_TABS];
    uiState?: UIState;
  } = {},
) =>
  render(
    <SettingsContext.Provider value={mockSettings}>
      <ShellFocusContext.Provider value={true}>
        <UIStateContext.Provider value={opts.uiState ?? createUIState()}>
          <KeypressProvider kittyProtocolEnabled={false}>
            <ExtensionsManagerDialog
              onClose={opts.onClose ?? vi.fn()}
              config={config}
              initialTab={opts.initialTab}
            />
          </KeypressProvider>
        </UIStateContext.Provider>
      </ShellFocusContext.Provider>
    </SettingsContext.Provider>,
  );

// 【補足】ANSI エスケープシーケンス（文字色などの制御コード）を取り除き、
// 行の文字数を正しく数えられるようにする。
const stripAnsi = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/\u001b\[[0-9;]*m/g, '');

// ink-testing-library hard-codes an 80/100-column buffer, which is too narrow
// to reproduce wide-terminal layout bugs. Render through ink directly with a
// custom wide stdout so the dialog lays out at the requested width.
//
// 日本語
// ink-testing-library は 80/100 桁のバッファ幅が固定されており、広い端末でだけ起きる
// レイアウトのバグを再現するには狭すぎる。そこで独自の広い stdout を用意して ink で直接描画し、
// 指定した幅でダイアログをレイアウトさせる。
// 【補足】stdout/stderr/stdin は EventEmitter に必要なプロパティを足した偽物（ダックタイピング）。
// write() に渡されたフレームを lastFrame に保存して後から検証する。
const renderWide = (config: Config, columns: number) => {
  let lastFrame = '';
  const stdout = Object.assign(new EventEmitter(), {
    columns,
    rows: 50,
    write: (frame: string) => {
      lastFrame = frame;
    },
  });
  const stderr = Object.assign(new EventEmitter(), {
    columns,
    rows: 50,
    write: () => {},
  });
  // A TTY-like stdin so KeypressProvider can enable raw mode (ink-testing-
  // library supplies one; ink's real render against a custom stdout does not).
  // （訳）KeypressProvider が raw モード（1 キーごとに入力を受け取るモード）を有効化できるよう、
  // TTY 風の stdin を用意する（ink-testing-library なら用意してくれるが、
  // 独自 stdout で ink の本物の render を使う場合は用意されない）。
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: () => {},
    setEncoding: () => {},
    resume: () => {},
    pause: () => {},
    ref: () => {},
    unref: () => {},
    read: () => null,
  });
  const instance = inkRender(
    <SettingsContext.Provider value={mockSettings}>
      <ShellFocusContext.Provider value={true}>
        <UIStateContext.Provider value={createUIState()}>
          <KeypressProvider kittyProtocolEnabled={false}>
            <ExtensionsManagerDialog onClose={vi.fn()} config={config} />
          </KeypressProvider>
        </UIStateContext.Provider>
      </ShellFocusContext.Provider>
    </SettingsContext.Provider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      // debug:true makes ink write the full frame synchronously (as
      // ink-testing-library does) instead of throttled cursor-diff output.
      // （訳）debug:true にすると、ink は間引かれたカーソル差分出力ではなく、
      // フレーム全体を同期的に書き出す（ink-testing-library と同じ挙動）。
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  );
  return { lastFrame: () => lastFrame, unmount: instance.unmount };
};

describe('ExtensionsManagerDialog (tabbed)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】タブバーに Discover / Installed / Sources の 3 タブが表示されること。
  it('renders the tab bar with all three tabs', () => {
    const { lastFrame } = renderDialog(createConfig(createManager()));
    const frame = lastFrame();
    expect(frame).toContain('Discover');
    expect(frame).toContain('Installed');
    expect(frame).toContain('Sources');
  });

  it('caps its width on a wide terminal so the status column is not clipped', async () => {
    // Regression: the dialog computed boxWidth = columns - 4 with no cap, while
    // the app's main content area is capped at 100 cols (AppContainer). On a
    // wide terminal the dialog overflowed its container and the right-aligned
    // status column ("Extension v… (…)") was clipped off-screen to a sliver
    // ("扩…"). The dialog must stay within ~100 columns regardless of terminal
    // width. Rendered through a 200-column stdout to exercise the wide case.
    //
    // 日本語
    // 回帰テスト: 以前ダイアログは boxWidth = columns - 4 を上限なしで計算していたが、
    // アプリのメインコンテンツ領域は 100 桁に制限されている（AppContainer）。広い端末では
    // ダイアログがコンテナからはみ出し、右寄せのステータス列（"Extension v… (…)"）が画面外に
    // 押し出されて切れ端（"扩…"）しか見えなかった。端末幅に関係なく約 100 桁以内に収まる
    // 必要がある。広い端末のケースを試すため 200 桁の stdout で描画する。
    // 【補足】ダイアログは useTerminalSize 経由で process.stdout.columns を読むため、
    // 一時的に 200 に書き換え、finally で必ず元に戻す（他のテストへの影響を防ぐ）。
    const original = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    Object.defineProperty(process.stdout, 'columns', {
      value: 200,
      configurable: true,
    });
    let unmount: (() => void) | undefined;
    try {
      const r = renderWide(
        createConfig(
          createManager({
            extensions: [mockExtension('alpha'), mockExtension('beta', false)],
          }),
        ),
        200,
      );
      unmount = r.unmount;
      await waitFor(() => {
        expect(stripAnsi(r.lastFrame())).toContain('alpha');
      });
      const frame = stripAnsi(r.lastFrame());
      // No rendered line spills past the ~100-col content area (the uncapped
      // dialog produced ~196-col lines and clipped the status column).
      // （訳）描画されたどの行も約 100 桁のコンテンツ領域を超えないこと
      // （上限なしのダイアログは約 196 桁の行を出し、ステータス列が切れていた）。
      const widest = Math.max(...frame.split('\n').map((line) => line.length));
      expect(widest).toBeLessThanOrEqual(102);
      // And the status column is fully present, not truncated to a sliver.
      // （訳）さらに、ステータス列が切れ端ではなく完全に表示されていること。
      expect(frame).toMatch(/v1\.0\.0\s*\([^)]+\)/);
    } finally {
      unmount?.();
      if (original) {
        Object.defineProperty(process.stdout, 'columns', original);
      } else {
        // Non-TTY (CI/piped stdout): `columns` is inherited from the prototype,
        // so there was no own-property to restore. Delete the override we added
        // so it doesn't leak `200` into later test files via useTerminalSize.
        // （訳）非 TTY（CI やパイプ経由の stdout）では `columns` はプロトタイプから
        // 継承されており、復元すべき自身のプロパティが無い。追加した上書きを削除して、
        // useTerminalSize 経由で後続のテストファイルに `200` が漏れないようにする。
        delete (process.stdout as unknown as Record<string, unknown>)[
          'columns'
        ];
      }
    }
  });

  // 【補足】Discover タブに、discoverPlugins() が返したプラグイン一覧が表示され、
  // インストール済みのものには「installed」と付くこと。
  // discoverPlugins は非同期なので waitFor で描画を待つ。
  it('shows discovered plugins on the Discover tab', async () => {
    const discovered: DiscoveredPlugin[] = [
      {
        marketplaceName: 'Skills',
        name: 'pdf',
        description: 'PDF tools',
        installSource: 'anthropics/skills:pdf',
        installed: false,
      },
      {
        marketplaceName: 'Skills',
        name: 'docx',
        installSource: 'anthropics/skills:docx',
        installed: true,
      },
    ];
    const { lastFrame } = renderDialog(
      createConfig(createManager({ discovered })),
      { initialTab: EXTENSIONS_TABS.DISCOVER },
    );
    await waitFor(() => {
      expect(lastFrame()).toContain('pdf');
    });
    expect(lastFrame()).toContain('docx');
    expect(lastFrame()).toContain('installed');
  });

  // 【補足】Discover タブで Enter を押すと、Claude Code（CC）風のプラグイン詳細画面が開き、
  // 提供元マーケットプレイス・作者・インストールされるスキル一覧と、
  // インストール先スコープ（ユーザー / プロジェクト）を選ぶ操作メニューが表示されること。
  it('opens a CC-style plugin detail with an inline scope selector on Enter', async () => {
    const discovered: DiscoveredPlugin[] = [
      {
        marketplaceName: 'claude-plugins-official',
        name: '42crunch-api-security-testing',
        description: 'Automate API security directly in your workflow.',
        author: '42Crunch',
        homepage: 'https://example.com/42crunch',
        components: { skills: ['42crunch-audit', '42crunch-scan'] },
        installSource: 'owner/repo:42crunch-api-security-testing',
        installed: false,
      },
    ];
    const { stdin, lastFrame } = renderDialog(
      createConfig(createManager({ discovered })),
      { initialTab: EXTENSIONS_TABS.DISCOVER },
    );
    await waitFor(() => {
      expect(lastFrame()).toContain('42crunch-api-security-testing');
    });
    stdin.write('\r'); // Enter -> detail （Enter で詳細画面へ）
    await waitFor(() => {
      expect(lastFrame()).toContain('Extension details');
    });
    const frame = lastFrame();
    expect(frame).toContain('from claude-plugins-official');
    expect(frame).toContain('By: 42Crunch');
    expect(frame).toContain('Will install:');
    expect(frame).toContain('42crunch-audit');
    // Inline action selector with the two scopes + homepage + back.
    // （訳）2 つのスコープ + ホームページを開く + 戻る、の操作メニューが画面内に並ぶ。
    expect(frame).toContain('Install for you (user scope)');
    expect(frame).toContain('project scope');
    expect(frame).toContain('Open homepage');
    expect(frame).toContain('Back to extension list');
  });

  // 【補足】15 件の長い一覧は表示範囲（ウィンドウ）に収まる分だけ描画され、
  // 「(1/15)」の件数ヘッダー・検索ボックス・「more below」のスクロールヒントが出ること。
  // 末尾の plugin-14 は初期表示範囲の外なので描画されない。
  it('windows a long Discover list with a scroll hint and count header', async () => {
    const discovered: DiscoveredPlugin[] = Array.from(
      { length: 15 },
      (_, i) => ({
        marketplaceName: 'mkt',
        name: `plugin-${i}`,
        installSource: `owner/repo:plugin-${i}`,
        installed: false,
      }),
    );
    const { lastFrame } = renderDialog(
      createConfig(createManager({ discovered })),
      { initialTab: EXTENSIONS_TABS.DISCOVER },
    );
    await waitFor(() => {
      expect(lastFrame()).toContain('plugin-0');
    });
    const frame = lastFrame();
    expect(frame).toContain('Discover extensions');
    expect(frame).toContain('(1/15)');
    expect(frame).toContain('Search'); // search box （検索ボックス）
    // Not all 15 fit; the more-below indicator is shown.
    // （訳）15 件全部は収まらないので「下にまだある」表示が出る。
    expect(frame).toContain('more below');
    // The last item is scrolled out of the initial window.
    // （訳）最後の項目は初期表示範囲の外にある。
    expect(frame).not.toContain('plugin-14');
  });

  // 【補足】Discover タブでは、文字キーを打つだけで（検索欄へ移動せずに）一覧が
  // 絞り込まれること（type-to-search）。"beta" と打つと beta だけが残り (1/1) になる。
  it('filters the Discover list as you type', async () => {
    const discovered: DiscoveredPlugin[] = [
      {
        marketplaceName: 'm',
        name: 'alpha',
        installSource: 'o/r:alpha',
        installed: false,
      },
      {
        marketplaceName: 'm',
        name: 'beta',
        installSource: 'o/r:beta',
        installed: false,
      },
      {
        marketplaceName: 'm',
        name: 'gamma',
        installSource: 'o/r:gamma',
        installed: false,
      },
    ];
    const { stdin, lastFrame } = renderDialog(
      createConfig(createManager({ discovered })),
      { initialTab: EXTENSIONS_TABS.DISCOVER },
    );
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    for (const ch of 'beta') {
      stdin.write(ch); // type-to-search, one printable char at a time （入力即検索。表示可能文字を 1 文字ずつ送る）
    }
    await waitFor(() => {
      expect(lastFrame()).toContain('beta');
      expect(lastFrame()).not.toContain('alpha');
    });
    expect(lastFrame()).not.toContain('gamma');
    expect(lastFrame()).toContain('(1/1)');
  });

  // 【補足】発見されたプラグインが 0 件のとき、空の一覧ではなく
  // 「No extensions discovered」（マーケットプレイス追加を促す案内）を表示すること。
  it('prompts to add a marketplace when none discovered', async () => {
    const { lastFrame } = renderDialog(createConfig(createManager()), {
      initialTab: EXTENSIONS_TABS.DISCOVER,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('No extensions discovered');
    });
  });

  // 【補足】Installed タブでは、有効な拡張はスコープ別グループ（User level 等）に、
  // 無効化された拡張は Disabled グループに分けて表示されること。
  it('groups installed plugins by scope on the Installed tab', async () => {
    const config = createConfig(
      createManager({
        extensions: [
          mockExtension('alpha', true),
          mockExtension('beta', false),
        ],
        scopes: { alpha: 'user' },
      }),
    );
    const { lastFrame } = renderDialog(config, {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    const frame = lastFrame();
    expect(frame).toContain('User level');
    expect(frame).toContain('Disabled');
    expect(frame).toContain('beta');
    // Plugins show their type + version (parallel to "MCP"), not a bare version.
    // （訳）プラグインはバージョン番号だけでなく「種類 + バージョン」を表示する（MCP 行の "MCP" 表記と対になる形）。
    expect(frame).toContain('Extension v1.0.0');
  });

  // 【補足】拡張機能に同梱された MCP サーバー（設定の extensionName が拡張名を指す）は、
  // 親の拡張の下に「└」付きでインデント表示されること。さらに
  // - グループ件数にはトップレベル項目（拡張 2 件）だけを数える
  // - MCP 行には有効/無効ではなく実際の接続状態（disconnected 等）を表示する
  // - その行で Enter を押すと MCP 詳細画面が開き、Source に Extension と表示される
  // ことを検証する。
  it('nests extension-bundled MCP servers under their extension on the Installed tab', async () => {
    const ext = mockExtension('alpha', true);
    (ext as unknown as { mcpServers: Record<string, unknown> }).mcpServers = {
      'alpha-mcp': { command: 'node' },
    };
    const config = createConfig(
      createManager({ extensions: [ext, mockExtension('beta', true)] }),
      {
        mcpServers: {
          'alpha-mcp': { command: 'node', extensionName: 'alpha' },
        },
      },
    );
    const { stdin, lastFrame } = renderDialog(config, {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha-mcp');
    });
    const frame = lastFrame()!;
    // Bundled MCP renders indented under its parent extension.
    // （訳）同梱 MCP は親の拡張の下にインデントして描画される。
    expect(frame).toContain('└ alpha-mcp');
    // The group count only includes top-level items (the two extensions).
    // （訳）グループ件数はトップレベル項目（2 つの拡張）だけを数える。
    expect(frame).toContain('User level (2)');
    // MCP rows show the live connection state, not a bare enabled flag.
    // （訳）MCP 行は単なる有効フラグではなく、現在の接続状態を表示する。
    expect(frame).toContain('disconnected');
    // Enter on the nested row opens the MCP detail view with Extension source.
    // （訳）入れ子の行で Enter を押すと、ソースが Extension の MCP 詳細画面が開く。
    // 【補足】'\x1B[B' は下矢印キーの ANSI エスケープシーケンス。選択中の行には
    // ●（︎ はテキスト表示を指定する異体字セレクタ）が付くので、それで移動完了を待つ。
    stdin.write('\x1B[B'); // down: alpha -> alpha-mcp （下矢印で alpha から alpha-mcp へ）
    await waitFor(() => {
      expect(lastFrame()).toMatch(/●\uFE0E\s+└ alpha-mcp/);
    });
    stdin.write('\r');
    await waitFor(() => {
      expect(lastFrame()).toContain('Source:');
    });
    expect(lastFrame()).toContain('Extension');
  });

  // 【補足】OAuth 認証が必要な MCP サーバー（core の mcpServerRequiresOAuth マップに登録済み）は、
  // 「(active)」ではなく「needs authentication」と表示されること。
  // mcpServerRequiresOAuth はモジュール全体で共有されるグローバルな Map なので、
  // finally で必ず削除して他のテストに影響させない。
  it('shows needs-authentication for an MCP that failed auth instead of a bare active state', async () => {
    mcpServerRequiresOAuth.set('oauth-mcp', true);
    try {
      const config = createConfig(createManager(), {
        mcpServers: { 'oauth-mcp': { command: 'node' } },
      });
      const { lastFrame } = renderDialog(config, {
        initialTab: EXTENSIONS_TABS.INSTALLED,
      });
      await waitFor(() => {
        expect(lastFrame()).toContain('oauth-mcp');
      });
      expect(lastFrame()).toContain('needs authentication');
      expect(lastFrame()).not.toContain('(active)');
    } finally {
      mcpServerRequiresOAuth.delete('oauth-mcp');
    }
  });

  // 【補足】拡張に同梱された MCP サーバーの行で Space を押すと、拡張全体ではなく
  // そのサーバーだけが無効化されること。無効化は settings の mcp.excluded ではなく
  // 拡張側に記録される（manager.setMcpServerDisabled('alpha', 'alpha-mcp', true)）。
  it('disables an extension-bundled MCP server individually with Space', async () => {
    const ext = mockExtension('alpha', true);
    (ext as unknown as { mcpServers: Record<string, unknown> }).mcpServers = {
      'alpha-mcp': { command: 'node' },
    };
    const manager = createManager({ extensions: [ext] });
    const config = createConfig(manager, {
      mcpServers: {
        'alpha-mcp': { command: 'node', extensionName: 'alpha' },
      },
    });
    const { stdin, lastFrame } = renderDialog(config, {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha-mcp');
    });
    stdin.write('\x1B[B'); // down: alpha -> alpha-mcp （下矢印で alpha-mcp へ）
    await waitFor(() => {
      expect(lastFrame()).toMatch(/●\uFE0E\s+└ alpha-mcp/);
    });
    stdin.write(' '); // Space -> disable just this server （Space でこのサーバーだけ無効化）
    await waitFor(() => {
      // The disable is recorded against the extension, not mcp.excluded.
      // （訳）無効化は mcp.excluded ではなく、拡張機能側に記録される。
      expect(manager.setMcpServerDisabled).toHaveBeenCalledWith(
        'alpha',
        'alpha-mcp',
        true,
      );
    });
  });

  // 【補足】Installed タブで f キーを押すと、選択中の拡張のお気に入りが切り替わること。
  it('toggles favorite when pressing f on the Installed tab', async () => {
    const manager = createManager({
      extensions: [mockExtension('alpha', true)],
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    stdin.write('f');
    await waitFor(() => {
      expect(manager.toggleFavorite).toHaveBeenCalledWith('alpha');
    });
  });

  // 【補足】お気に入り登録後に一覧が再グループ化・再読み込みされ、Favorites グループが
  // 現れること。toggleFavorite と getFavorites を共有配列 favorites で連動させ、
  // 本物の ExtensionManager のように「切り替えた結果が次の取得に反映される」状態を再現している。
  // 再描画が固まったり空になったりせず、他の項目（beta）も表示され続けることも確認する。
  it('moves a plugin into the Favorites group after favoriting (regroup/reload)', async () => {
    const favorites: string[] = [];
    const manager = createManager({
      extensions: [mockExtension('alpha', true), mockExtension('beta', true)],
    });
    manager.getFavorites = vi.fn(() => [...favorites]);
    manager.toggleFavorite = vi.fn((name: string) => {
      const i = favorites.indexOf(name);
      if (i >= 0) {
        favorites.splice(i, 1);
        return false;
      }
      favorites.push(name);
      return true;
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    // Initially there is no Favorites group.
    // （訳）最初は Favorites グループが存在しない。
    expect(lastFrame()).not.toContain('Favorites');
    stdin.write('f'); // favorite the selected item (alpha, first in the list) （選択中の先頭項目 alpha をお気に入りに）
    await waitFor(() => {
      expect(lastFrame()).toContain('Favorites');
    });
    expect(manager.toggleFavorite).toHaveBeenCalledWith('alpha');
    // The list re-rendered cleanly (no stuck/empty frame) and still shows beta.
    // （訳）一覧は正しく再描画され（固まったり空のフレームになったりせず）、beta も表示されている。
    expect(lastFrame()).toContain('beta');
  });

  // 【補足】Sources（Marketplaces）タブに「Add new」セクション（拡張のインストール /
  // マーケットプレイス追加の操作行）と、登録済みマーケットプレイス一覧のセクションが出ること。
  it('shows the install/add actions and grouped sections on the Marketplaces tab', async () => {
    const config = createConfig(
      createManager({
        sources: [
          { name: 'Skills', source: 'anthropics/skills', type: 'github' },
        ],
      }),
    );
    const { lastFrame } = renderDialog(config, {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Add new marketplace');
    });
    const frame = lastFrame();
    // 'Add new' is the section title for the action rows; it also appears inside
    // '+ Add new marketplace', so assert it renders at least twice (title + row).
    // （訳）'Add new' は操作行のセクション見出しだが '+ Add new marketplace' の中にも
    // 現れるので、少なくとも 2 回（見出し + 行）出現することを確認する。
    // 【補足】split で分割した要素数 - 1 = 出現回数、という数え方。
    expect((frame?.split('Add new').length ?? 1) - 1).toBeGreaterThanOrEqual(2);
    expect(frame).toContain('Install a new extension');
    expect(frame).toContain('Claude plugin marketplace'); // (Claude) annotation （Claude 形式である旨の注記）
    expect(frame).toContain('Marketplaces'); // section header （セクション見出し）
    expect(frame).toContain('Skills');
  });

  // 【補足】マーケットプレイスの行で Enter を押すと Claude Code 風の詳細画面が開き、
  // 利用可能な拡張数・そのうちインストール済みの拡張・操作（閲覧 / 更新 / 削除）、
  // そしてフッターに R（再読み込み）のショートカットが表示されること。
  // loadSource() のモックがマーケットプレイスのマニフェスト（plugins 一覧）を返す。
  it('shows a CC-style marketplace detail with installed plugins and actions', async () => {
    const manager = createManager({
      extensions: [mockExtension('pdf', true)], // installed, belongs to Skills （インストール済みで Skills に属する）
      sources: [
        { name: 'Skills', source: 'anthropics/skills', type: 'github' },
      ],
    });
    manager.loadSource = vi.fn().mockResolvedValue({
      name: 'Skills',
      owner: { name: 'o', email: 'e' },
      plugins: [
        { name: 'pdf', version: '1', description: 'PDF tools', source: 'a/s' },
        { name: 'docx', version: '1', source: 'a/s' },
      ],
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    // Wait until the list has loaded (and the keypress handler re-subscribed).
    // （訳）一覧の読み込み（とキー入力ハンドラーの再登録）が終わるまで待つ。
    await waitFor(() => {
      expect(lastFrame()).toContain('Skills');
    });
    // Installed extensions are not listed here; rows are:
    // Install ext (0), Add marketplace (1), Skills (2).
    // （訳）ここではインストール済み拡張は一覧に出ない。行の並びは
    // 拡張のインストール (0)、マーケットプレイス追加 (1)、Skills (2)。
    // 【補足】そのため下矢印を 2 回押して Skills 行を選択する。
    stdin.write('\x1B[B');
    stdin.write('\x1B[B');
    await waitFor(() => {
      expect(lastFrame()).toContain('●\uFE0E Skills');
    });
    stdin.write('\r'); // Enter -> open detail （Enter で詳細を開く）
    await waitFor(() => {
      expect(lastFrame()).toContain('available extensions');
    });
    const frame = lastFrame();
    expect(frame).toContain('2 available extensions');
    // The detail still reflects which of this marketplace's plugins are
    // installed, even though the tab list no longer shows extensions.
    // （訳）タブの一覧にはもう拡張が出ないが、詳細画面ではこのマーケットプレイスの
    // プラグインのうちどれがインストール済みかを引き続き示す。
    expect(frame).toContain('Installed extensions (1):');
    expect(frame).toContain('pdf');
    expect(frame).toContain('Browse extensions (2)');
    expect(frame).toContain('Update marketplace');
    expect(frame).toContain('Remove marketplace');
    // The footer advertises the R refresh shortcut once the detail has loaded.
    // （訳）詳細の読み込みが終わると、フッターに R（再読み込み）ショートカットが表示される。
    await waitFor(() => {
      expect(lastFrame()).toContain('R refresh');
    });
  });

  // 【補足】マーケットプレイス詳細のインストール済み一覧が長い（8 件）場合、
  // 先頭 5 件だけ表示し、残りは「and 3 more」の 1 行にまとめること。
  it('collapses a long installed-plugins list in the marketplace detail', async () => {
    const installed = Array.from({ length: 8 }, (_, i) =>
      mockExtension(`ext-${i}`, true),
    );
    const manager = createManager({
      extensions: installed,
      sources: [
        { name: 'Skills', source: 'anthropics/skills', type: 'github' },
      ],
    });
    manager.loadSource = vi.fn().mockResolvedValue({
      name: 'Skills',
      owner: { name: 'o', email: 'e' },
      plugins: installed.map((ext) => ({
        name: ext.name,
        version: '1',
        source: 'a/s',
      })),
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Skills');
    });
    stdin.write('\x1B[B');
    stdin.write('\x1B[B');
    await waitFor(() => {
      expect(lastFrame()).toContain('●\uFE0E Skills');
    });
    stdin.write('\r'); // open detail （詳細を開く）
    await waitFor(() => {
      expect(lastFrame()).toContain('Installed extensions (8):');
    });
    const frame = lastFrame();
    // First five are shown; the rest collapse into a summary line.
    // （訳）最初の 5 件を表示し、残りは要約の 1 行に折りたたむ。
    expect(frame).toContain('ext-0');
    expect(frame).toContain('ext-4');
    expect(frame).not.toContain('ext-5');
    expect(frame).toContain('and 3 more');
  });

  // 【補足】マーケットプレイスの読み込み失敗時にエラーと「Press R to retry」を表示し、
  // R キーで再読み込みできること。loadSource は 1 回目 null（失敗）、2 回目成功を返すよう
  // mockResolvedValueOnce を連結して設定している。
  it('retries a failed marketplace load when R is pressed', async () => {
    const manager = createManager({
      sources: [
        { name: 'Skills', source: 'anthropics/skills', type: 'github' },
      ],
    });
    // First load fails (null), retry succeeds.
    // （訳）最初の読み込みは失敗（null）し、再試行は成功する。
    manager.loadSource = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        name: 'Skills',
        owner: { name: 'o', email: 'e' },
        plugins: [{ name: 'pdf', version: '1', source: 'a/s' }],
      });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Skills');
    });
    stdin.write('\x1B[B');
    stdin.write('\x1B[B');
    await waitFor(() => {
      expect(lastFrame()).toContain('●\uFE0E Skills');
    });
    stdin.write('\r'); // open detail -> first load fails （詳細を開く → 1 回目の読み込みは失敗）
    await waitFor(() => {
      expect(lastFrame()).toContain('Could not load this marketplace.');
    });
    // The retry hint shows both inline and in the bottom footer.
    // （訳）再試行のヒントは本文中と下部フッターの両方に表示される（だから出現回数が 2）。
    await waitFor(() => {
      expect((lastFrame()?.split('Press R to retry').length ?? 1) - 1).toBe(2);
    });
    stdin.write('r'); // retry -> second load succeeds （再試行 → 2 回目は成功）
    await waitFor(() => {
      expect(lastFrame()).toContain('1 available extensions');
    });
    expect(manager.loadSource).toHaveBeenCalledTimes(2);
  });

  // 【補足】マーケットプレイス詳細で「Browse extensions」を選ぶと Discover タブへ移動し、
  // そのマーケットプレイス（Skills）のプラグインだけに絞り込まれた一覧が出ること
  // （別マーケットプレイス Other の zzz は表示されない）。
  it('Browse plugins jumps to Discover filtered by the marketplace', async () => {
    const manager = createManager({
      sources: [
        { name: 'Skills', source: 'anthropics/skills', type: 'github' },
      ],
      discovered: [
        {
          marketplaceName: 'Skills',
          name: 'pdf',
          installSource: 'a/s:pdf',
          installed: false,
        },
        {
          marketplaceName: 'Skills',
          name: 'docx',
          installSource: 'a/s:docx',
          installed: false,
        },
        {
          marketplaceName: 'Other',
          name: 'zzz',
          installSource: 'o/o:zzz',
          installed: false,
        },
      ],
    });
    manager.loadSource = vi.fn().mockResolvedValue({
      name: 'Skills',
      owner: { name: 'o', email: 'e' },
      plugins: [
        { name: 'pdf', version: '1', source: 'a/s' },
        { name: 'docx', version: '1', source: 'a/s' },
      ],
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Skills'); // list loaded （一覧の読み込み完了）
    });
    // Rows: Install ext (0), Add marketplace (1), Skills (2).
    // （訳）行の並び: 拡張のインストール (0)、マーケットプレイス追加 (1)、Skills (2)。
    stdin.write('\x1B[B');
    stdin.write('\x1B[B');
    await waitFor(() => {
      expect(lastFrame()).toContain('●\uFE0E Skills');
    });
    stdin.write('\r'); // Enter -> detail （Enter で詳細へ）
    await waitFor(() => {
      expect(lastFrame()).toContain('Browse extensions (2)');
    });
    stdin.write('\r'); // select "Browse extensions" -> Discover filtered （「Browse extensions」を選ぶと絞り込み済みの Discover へ）
    await waitFor(() => {
      expect(lastFrame()).toContain('Discover extensions');
    });
    const frame = lastFrame();
    // Filtered to the Skills marketplace: its extensions show, the other not.
    // （訳）Skills マーケットプレイスで絞り込まれている。その拡張は表示され、他は表示されない。
    expect(frame).toContain('Skills');
    expect(frame).toContain('pdf');
    expect(frame).toContain('docx');
    expect(frame).not.toContain('zzz');
  });

  // 【補足】Tab キーで次のタブへ切り替わること（Installed → Discover）。
  it('switches tabs with the Tab key', async () => {
    const config = createConfig(
      createManager({ extensions: [mockExtension('alpha', true)] }),
    );
    const { stdin, lastFrame } = renderDialog(config);
    // Starts on Installed (first tab).
    // （訳）最初は Installed（先頭のタブ）から始まる。
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    stdin.write('\t'); // -> Discover （Discover タブへ）
    await waitFor(() => {
      expect(lastFrame()).toContain('No extensions discovered');
    });
  });

  // 【補足】タブの最上位画面で Esc を押すと onClose が呼ばれ、ダイアログが閉じること。
  // `await waitFor(() => {})` は初回描画（useEffect によるキー購読の登録）を待つためのもの。
  it('closes on Escape from a tab root', async () => {
    const onClose = vi.fn();
    const { stdin } = renderDialog(createConfig(createManager()), { onClose });
    await waitFor(() => {});
    stdin.write('\x1b'); // escape （Esc キー）
    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
  });

  // 【補足】タブ内のサブ画面（拡張インストールの入力画面など）を開いているときの Esc は、
  // ダイアログを閉じずに一覧へ戻るだけであること。これが無いと、入力途中に Esc で
  // 1 段戻ろうとしただけでダイアログ全体が閉じてしまう。
  it('does not close on Escape while a tab sub-view is open', async () => {
    const onClose = vi.fn();
    const manager = createManager();
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      onClose,
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Install a new extension');
    });
    stdin.write('\r'); // Enter on row 0 -> install-extension sub-view (locks tabs) （0 行目で Enter → 拡張インストールのサブ画面。タブ切替はロックされる）
    await waitFor(() => {
      expect(lastFrame()).toContain('Enter extension source:');
    });
    stdin.write('\x1b'); // Escape should return to the list, not close the dialog （Esc はダイアログを閉じず一覧へ戻るべき）
    await waitFor(() => {
      expect(lastFrame()).toContain('Install a new extension');
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】「Install a new extension」行で Enter を押すと、インストール元の入力画面が開き、
  // 受け付ける形式（GitHub の owner/repo、npm の @scope/name）の例が表示されること。
  it('opens the install-extension input view on Enter', async () => {
    const { stdin, lastFrame } = renderDialog(createConfig(createManager()), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Install a new extension');
    });
    stdin.write('\r'); // Enter on the first row (Install a new extension) （先頭行「Install a new extension」で Enter）
    await waitFor(() => {
      expect(lastFrame()).toContain('Install Extension');
    });
    const frame = lastFrame();
    expect(frame).toContain('Enter extension source:');
    expect(frame).toContain('owner/repo (GitHub)');
    expect(frame).toContain('@scope/name (npm)');
  });

  // 【補足】UI state に未処理のインストール同意リクエスト（confirmUpdateExtensionRequests）が
  // あるとき、タブの中身の代わりに「この拡張を信頼しますか？」の確認プロンプトを表示すること。
  // インストール処理（core 側）が同意を求めると、このキューに要求が積まれる。
  it('renders a pending install consent prompt in place of the tabs', async () => {
    const uiState = {
      extensionsUpdateState: new Map<string, ExtensionUpdateState>(),
      confirmUpdateExtensionRequests: [
        { prompt: 'Do you trust this extension?', onConfirm: vi.fn() },
      ],
      settingInputRequests: [],
      pluginChoiceRequests: [],
    } as unknown as UIState;
    const { lastFrame } = renderDialog(createConfig(createManager()), {
      initialTab: EXTENSIONS_TABS.DISCOVER,
      uiState,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Do you trust this extension?');
    });
    // The tab content is hidden while the prompt is shown, but the dialog
    // (and its tab state) stays mounted.
    // （訳）プロンプト表示中はタブの中身が隠れるが、ダイアログ（とタブの状態）は
    // マウントされたまま保持される。
    // 【補足】アンマウントしてしまうと、同意後に元のタブ・選択位置へ戻れなくなる。
    expect(lastFrame()).not.toContain('Discover extensions');
  });

  // 【補足】ダイアログから拡張を更新して成功したら、最終的な状態（UPDATED）が
  // アプリ全体の更新状態マップへ dispatchExtensionStateUpdate({type:'SET_STATE', ...}) で
  // 反映され、メニューから「Update Now」が消えること。
  // updateExtension のモックは本物と同様にコールバックで UPDATING → UPDATED と状態を通知する。
  // これが無いと、更新済みなのにアプリ側では「更新あり」のまま表示され続ける。
  it('adopts the state a successful update settled on into the app-level map', async () => {
    const manager = createManager({ extensions: [mockExtension('alpha')] });
    manager.updateExtension = vi.fn(
      async (
        ext: Extension,
        _state: ExtensionUpdateState,
        callback: (name: string, state: ExtensionUpdateState) => void,
      ) => {
        callback(ext.name, ExtensionUpdateState.UPDATING);
        callback(ext.name, ExtensionUpdateState.UPDATED);
        return {
          name: ext.name,
          originalVersion: '1.0.0',
          updatedVersion: '1.0.1',
        };
      },
    );
    const dispatchExtensionStateUpdate = vi.fn();
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      uiState: createUIState(
        new Map([['alpha', ExtensionUpdateState.UPDATE_AVAILABLE]]),
        dispatchExtensionStateUpdate,
      ),
    });

    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    stdin.write('\r'); // Enter -> plugin detail （Enter でプラグイン詳細へ）
    await waitFor(() => {
      expect(lastFrame()).toContain('Update Now');
    });
    // Disable, Add to Favorites, Change scope, Mark for Update, Update Now.
    // （訳）メニューの並びは Disable、Add to Favorites、Change scope、Mark for Update、Update Now。
    // 【補足】したがって下矢印 4 回で「Update Now」を選んで Enter する。
    for (let i = 0; i < 4; i++) {
      stdin.write('\x1B[B');
    }
    stdin.write('\r');

    await waitFor(() => {
      expect(dispatchExtensionStateUpdate).toHaveBeenCalledWith({
        type: 'SET_STATE',
        payload: { name: 'alpha', state: ExtensionUpdateState.UPDATED },
      });
    });
    // The extension is current again, so the menu stops offering the update.
    // （訳）拡張が最新になったので、メニューは更新を提示しなくなる。
    await waitFor(() => {
      expect(lastFrame()).not.toContain('Update Now');
    });
  });
});
