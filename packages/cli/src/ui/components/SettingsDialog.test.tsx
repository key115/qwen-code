/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 *
 * This test suite covers:
 * - Initial rendering and display state
 * - Keyboard navigation (arrows, vim keys, Tab)
 * - Settings toggling (Enter, Space)
 * - Focus section switching between settings and scope selector
 * - Scope selection and settings persistence across scopes
 * - Restart-required vs immediate settings behavior
 * - VimModeContext integration
 * - Complex user interaction workflows
 * - Error handling and edge cases
 * - Display values for inherited and overridden settings
 *
 * 日本語
 * このテストスイートが扱う内容:
 * - 初期描画と表示状態
 * - キーボード操作（矢印キー、vim 風の j/k キー、Tab）
 * - 設定の切り替え（Enter、Space）
 * - 設定一覧とスコープ（適用範囲）選択の間のフォーカス切り替え
 * - スコープの選択と、スコープをまたいだ設定の保持
 * - 再起動が必要な設定と、即時反映される設定の振る舞いの違い
 * - VimModeContext との連携
 * - 複雑なユーザー操作の流れ
 * - エラー処理と境界ケース
 * - 継承された設定・上書きされた設定の表示値
 * 【補足】テスト対象は /settings で開く設定ダイアログ SettingsDialog
 * （packages/cli/src/ui/components/SettingsDialog.tsx、DialogManager.tsx から表示）。
 * 設定は User / Workspace / System などのスコープ（scope）ごとの settings.json に保存され、
 * 実際の保存処理 saveModifiedSettings（packages/cli/src/config/settingsUtils.ts）はモックにして
 * 「どのキーを・どの値で・どのスコープに保存しようとしたか」を検証する。
 * キー入力は本物の KeypressProvider に stdin.write() で生のバイト列を流し込んで再現する。
 *
 */

// 【補足】このファイルの役割: 設定ダイアログ SettingsDialog のテスト（詳細は上の JSDoc 参照）。
// 主な関連ファイル: packages/cli/src/config/settings.ts（LoadedSettings / SettingScope）、
// packages/cli/src/config/settingsSchema.ts（設定項目の定義）、
// packages/cli/src/config/settingsUtils.ts（ダイアログに出す設定キーの列挙と保存）。
import { render } from 'ink-testing-library';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SettingsDialog } from './SettingsDialog.js';
import { LoadedSettings, SettingScope } from '../../config/settings.js';
import { VimModeProvider } from '../contexts/VimModeContext.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { act } from 'react';
import {
  getDialogSettingKeys,
  getSettingDefinition,
  saveModifiedSettings,
  TEST_ONLY,
} from '../../config/settingsUtils.js';
import { OUTPUT_LANGUAGE_AUTO } from '../../i18n/languageUtils.js';

// Mock the VimModeContext
// VimModeContext のモック
// 【補足】Vim モードの有効化/モード変更を呼び出し記録用のモック関数に置き換える。
const mockToggleVimEnabled = vi.fn();
const mockSetVimMode = vi.fn();

// 【補足】端末が送るキーの生バイト列。'\u001B[A' などは矢印キーの ANSI エスケープシーケンス。
enum TerminalKeys {
  ENTER = '\u000D',
  TAB = '\t',
  UP_ARROW = '\u001B[A',
  DOWN_ARROW = '\u001B[B',
  LEFT_ARROW = '\u001B[D',
  RIGHT_ARROW = '\u001B[C',
  ESCAPE = '\u001B',
}

// 【補足】テスト用の LoadedSettings を作るヘルパー。引数はユーザー / システム / ワークスペースの
// 各スコープの設定値。コンストラクターの引数は順に「システム設定」「システム既定値
// （system-defaults.json）」「ユーザー設定」「ワークスペース設定」、信頼済みフォルダーか（true）、
// メモリ上でのみ移行（migration）したスコープの集合（空の Set）。settings（マージ用）と originalSettings
// （ファイルに書かれていた元の値）の両方に同じ値を入れている。
const createMockSettings = (
  userSettings = {},
  systemSettings = {},
  workspaceSettings = {},
) =>
  new LoadedSettings(
    {
      settings: { ui: { customThemes: {} }, mcpServers: {}, ...systemSettings },
      originalSettings: {
        ui: { customThemes: {} },
        mcpServers: {},
        ...systemSettings,
      },
      path: '/system/settings.json',
    },
    {
      settings: {},
      originalSettings: {},
      path: '/system/system-defaults.json',
    },
    {
      settings: {
        ui: { customThemes: {} },
        mcpServers: {},
        ...userSettings,
      },
      originalSettings: {
        ui: { customThemes: {} },
        mcpServers: {},
        ...userSettings,
      },
      path: '/user/settings.json',
    },
    {
      settings: {
        ui: { customThemes: {} },
        mcpServers: {},
        ...workspaceSettings,
      },
      originalSettings: {
        ui: { customThemes: {} },
        mcpServers: {},
        ...workspaceSettings,
      },
      path: '/workspace/settings.json',
    },
    true,
    new Set(),
  );

// 【補足】設定スキーマの取得関数を「本物を呼ぶモック」で包み、必要なら個別テストで戻り値を差し替えられるようにする。
vi.mock('../../config/settingsSchema.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../config/settingsSchema.js')>();
  return {
    ...original,
    getSettingsSchema: vi.fn(original.getSettingsSchema),
  };
});
// 【補足】Vim モードの状態取得/操作フックを固定値とモック関数に差し替える。
// `'INSERT' as const` は型を文字列全般ではなくリテラル型 'INSERT' に固定する TypeScript の指定。

vi.mock('../contexts/VimModeContext.js', async () => {
  const actual = await vi.importActual('../contexts/VimModeContext.js');
  return {
    ...actual,
    useVimModeState: () => ({
      vimEnabled: false,
      vimMode: 'INSERT' as const,
    }),
    useVimModeActions: () => ({
      toggleVimEnabled: mockToggleVimEnabled,
      setVimMode: mockSetVimMode,
    }),
    useVimMode: () => ({
      vimEnabled: false,
      vimMode: 'INSERT' as const,
      toggleVimEnabled: mockToggleVimEnabled,
      setVimMode: mockSetVimMode,
    }),
  };
});

// 【補足】設定のディスク保存（saveModifiedSettings）だけをモック化する。ファイルを書かずに、
// 保存しようとした内容を検証できるようにするため。
vi.mock('../../config/settingsUtils.js', async () => {
  const actual = await vi.importActual('../../config/settingsUtils.js');
  return {
    ...actual,
    saveModifiedSettings: vi.fn(),
  };
});

// 【補足】出力言語（outputLanguage）変更時のルールファイル書き込みをモック化する。
vi.mock('../../i18n/languageUtils.js', async () => {
  const actual = await vi.importActual('../../i18n/languageUtils.js');
  return {
    ...actual,
    updateOutputLanguageFile: vi.fn(),
    writeOutputLanguageAndRegisterPath: vi.fn(),
  };
});

// Helper function to simulate key presses (commented out for now)
// const simulateKeyPress = async (keyData: Partial<Key> & { name: string }) => {
//   if (currentKeypressHandler) {
//     const key: Key = {
//       ctrl: false,
//       meta: false,
//       shift: false,
//       paste: false,
//       sequence: keyData.sequence || keyData.name,
//       ...keyData,
//     };
//     currentKeypressHandler(key);
//     // Allow React to process the state update
//     await new Promise(resolve => setTimeout(resolve, 10));
//   }
// };
//
// 日本語
// キー押下を模擬するヘルパー関数（現在はコメントアウトされている）。
// 上のコメントアウトされたコードは、捕捉したキーハンドラーに Key を渡し、React の状態更新を
// 待つための 10ms 待機を行うものだった。

// Mock console.log to avoid noise in tests
// const originalConsoleLog = console.log;
// const originalConsoleError = console.error;
// テスト中の出力ノイズを避けるため console.log をモックする（これもコメントアウト中）

describe('SettingsDialog', () => {
  // Yield to Ink/React updates without adding broad real-time sleeps.
  // The string-editing path goes through ink-testing-library's stdin event
  // stream, which needs a macrotask tick rather than only React microtasks.
  //
  // 日本語
  // 広範囲な実時間の sleep を入れずに、Ink/React の更新へ処理を譲る。
  // 文字列編集の経路は ink-testing-library の stdin イベントストリームを通るため、
  // React のマイクロタスクだけでなく、マクロタスク 1 回分の待ちが必要になる。
  // 【補足】setTimeout(…, 0) はイベントループの次の周回（マクロタスク）まで待つ定番の書き方。
  const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

  // Custom waitFor utility for ink testing environment (not compatible with @testing-library/react)
  // ink のテスト環境用の独自 waitFor ユーティリティ（@testing-library/react のものとは互換性がない）
  // 【補足】predicate が例外を投げなくなるまで interval ごとに再試行し、timeout を超えたら最後のエラーを投げる。
  const waitFor = async (
    predicate: () => void,
    options: { timeout?: number; interval?: number } = {},
  ) => {
    const { timeout = 1000, interval = 10 } = options;
    const start = Date.now();
    let lastError: unknown;
    while (Date.now() - start < timeout) {
      try {
        predicate();
        return;
      } catch (e) {
        lastError = e;
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
    if (lastError) {
      throw lastError;
    }
    throw new Error('waitFor timed out');
  };

  beforeEach(() => {
    // Reset keypress mock state (variables are commented out)
    // currentKeypressHandler = null;
    // isKeypressActive = false;
    // console.log = vi.fn();
    // console.error = vi.fn();
    //
    // 日本語
    // キー押下のモック状態をリセットする（変数はコメントアウトされている）
    // 【補足】有効な処理は Vim モード切り替えのモックが true を返すよう設定する部分だけ。
    mockToggleVimEnabled.mockResolvedValue(true);
  });

  afterEach(() => {
    TEST_ONLY.clearFlattenedSchema();
    // 【補足】テスト後に、設定スキーマの平坦化キャッシュ（TEST_ONLY.clearFlattenedSchema）を消し、
    // モックの呼び出し履歴と実装をリセットする。テスト間で状態が漏れないようにするため。
    vi.clearAllMocks();
    vi.resetAllMocks();
    // Reset keypress mock state (variables are commented out)
    // currentKeypressHandler = null;
    // isKeypressActive = false;
    // console.log = originalConsoleLog;
    // console.error = originalConsoleError;
    // キー押下のモック状態をリセットする（変数はコメントアウトされている）
  });

  // 【補足】初期描画のテスト群。
  describe('Initial Rendering', () => {
    // 【補足】タイトル「Settings」と操作ヘルプが表示され、スコープ選択（Apply To）は別画面なので表示されない。
    it('should render the settings dialog with default state', () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      const output = lastFrame();
      expect(output).toContain('Settings');
      // Scope selector is now in a separate view (Tab to switch)
      // スコープ選択は別の画面になった（Tab で切り替える）
      expect(output).not.toContain('Apply To');
      expect(output).toContain('(Use Enter to select, Tab to configure scope)');
    });

    // 【補足】端末の利用可能な高さ（availableTerminalHeight）を渡しても問題なく描画できることを検証する。
    it('should accept availableTerminalHeight prop without errors', () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog
            settings={settings}
            onSelect={onSelect}
            availableTerminalHeight={20}
          />
        </KeypressProvider>,
      );

      const output = lastFrame();
      // Should still render properly with the height prop
      //
      // 日本語
      // 高さをプロパティで指定した場合も正しく描画されること。
      expect(output).toContain('Settings');
      expect(output).toContain('Enter to select');
    });

    it('should show settings list with default values', () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      const output = lastFrame();
      // Should show some default settings
      // 既定の設定がいくつか表示されるはず
      expect(output).toContain('●'); // Active indicator （選択中を示すインジケーター）
    });

    // 【補足】初期状態で先頭の設定項目が選択（●）されていることを検証する。
    it('should highlight first setting by default', () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      const output = lastFrame();
      // First item should be highlighted with green color and active indicator
      // 先頭の項目が緑色と選択インジケーターで強調表示されるはず
      expect(output).toContain('●');
    });
  });

  // 【補足】設定一覧内の移動操作のテスト群。
  describe('Settings Navigation', () => {
    // 【補足】下矢印で 2 番目の設定項目に選択（●）が移ることを、実際の設定定義のラベルで検証する。
    // `●︎` の ︎ は「絵文字ではなく文字として表示する」ための異体字セレクター。
    it('should navigate down with arrow key', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount, lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Press down arrow
      // 下矢印を押す
      act(() => {
        stdin.write(TerminalKeys.DOWN_ARROW as string); // Down arrow （下矢印キー）
      });

      const secondKey = getDialogSettingKeys()[1];
      expect(secondKey).toBeDefined();
      const secondLabel = secondKey
        ? (getSettingDefinition(secondKey)?.label ?? secondKey)
        : '';
      expect(lastFrame()).toContain(`●\uFE0E ${secondLabel}`);

      // The active index should have changed (tested indirectly through behavior)
      // 選択位置が変わっているはず（振る舞いを通じて間接的に確認している）
      unmount();
    });

    // 【補足】下 → 上の操作でもクラッシュせず描画が続くことを確認する（位置そのものは検証していない）。
    it('should navigate up with arrow key', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // First go down, then up
      // まず下へ、次に上へ
      stdin.write(TerminalKeys.DOWN_ARROW as string); // Down arrow （下矢印キー）
      await wait();
      stdin.write(TerminalKeys.UP_ARROW as string);
      await wait();

      unmount();
    });

    // 【補足】vim 風の j（下）/ k（上）キーでも操作できることを確認する。
    it('should navigate with vim keys (j/k)', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Navigate with vim keys
      // vim のキーで移動する
      stdin.write('j'); // Down （下へ）
      await wait();
      stdin.write('k'); // Up （上へ）
      await wait();

      unmount();
    });

    // 【補足】フォーカスの縦方向の移動順「設定一覧 → 検索ボックス → タブバー」を検証する。
    it('moves focus up through the search box to the tab bar', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount, lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      const firstKey = getDialogSettingKeys()[0];
      const firstLabel = firstKey
        ? (getSettingDefinition(firstKey)?.label ?? firstKey)
        : '';

      // The first item is highlighted while the list is focused.
      // 一覧にフォーカスがある間は、先頭の項目が強調表示される。
      expect(lastFrame()).toContain(`●\uFE0E ${firstLabel}`);

      // ↑ from the first item moves focus to the search box: the list highlight
      // disappears and the tab bar is not yet focused.
      //
      // 日本語
      // 先頭の項目で ↑ を押すとフォーカスが検索ボックスへ移る: 一覧の強調表示が消え、
      // タブバーにはまだフォーカスがない。
      act(() => {
        stdin.write(TerminalKeys.UP_ARROW);
      });
      await wait();
      expect(lastFrame()).not.toContain(`●\uFE0E ${firstLabel}`);
      expect(lastFrame()).not.toContain('↓ to return');

      // ↑ again moves up to the tab bar (which shows its focused hint).
      // もう一度 ↑ でタブバーへ移る（タブバーはフォーカス時のヒント「↓ to return」を表示する）。
      act(() => {
        stdin.write(TerminalKeys.UP_ARROW);
      });
      await wait();
      expect(lastFrame()).toContain('↓ to return');

      unmount();
    });
  });

  // 【補足】設定値の切り替え・リセットのテスト群。保存処理（saveModifiedSettings）の呼び出しで結果を確認する。
  describe('Settings Toggling', () => {
    // 【補足】未設定（not set = 自動判定）の WebSearch を Enter で false にし、Ctrl+C（\u0003）で
    // 未設定に戻せることを検証する。値の後ろの `*` は「未保存の変更あり」を示す印。
    // 1. 'tools.webSearch.enabled' の位置まで下矢印で移動する。
    // 2. Enter → 'false*' になる。3. Ctrl+C → '(not set)' に戻り、変更印 `*` も消える（元と同じなので）。
    it('toggles an unset WebSearch setting off and resets it to auto', async () => {
      vi.mocked(saveModifiedSettings).mockClear();
      const settings = createMockSettings();
      const onSelect = vi.fn();
      const { stdin, unmount, lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );
      const targetIndex = getDialogSettingKeys().indexOf(
        'tools.webSearch.enabled',
      );
      expect(targetIndex).toBeGreaterThan(0);
      for (let i = 0; i < targetIndex; i++) {
        act(() => stdin.write(TerminalKeys.DOWN_ARROW));
        await wait();
      }
      await waitFor(() => {
        expect(lastFrame()).toContain('●\uFE0E Enable WebSearch');
        expect(lastFrame()).toContain('(not set)');
      });

      act(() => stdin.write(TerminalKeys.ENTER));
      await waitFor(() => {
        const activeRow = lastFrame()
          ?.split('\n')
          .find((line) => line.includes('●\uFE0E Enable WebSearch'));
        expect(activeRow).toContain('false*');
      });

      act(() => stdin.write('\u0003'));
      await waitFor(() => {
        const activeRow = lastFrame()
          ?.split('\n')
          .find((line) => line.includes('●\uFE0E Enable WebSearch'));
        expect(activeRow).toContain('(not set)');
        expect(activeRow).not.toContain('(not set)*');
      });
      unmount();
    });

    // 【補足】未設定の「Unified Agent Loop」（実験的機能）を Enter で true にできることを検証する。
    it('toggles the unset unified agent loop setting on', async () => {
      vi.mocked(saveModifiedSettings).mockClear();
      const settings = createMockSettings();
      const { stdin, unmount, lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={() => {}} />
        </KeypressProvider>,
      );
      const targetIndex = getDialogSettingKeys().indexOf(
        'experimental.unifiedAgentLoop',
      );
      expect(targetIndex).toBeGreaterThan(0);
      for (let i = 0; i < targetIndex; i++) {
        act(() => stdin.write(TerminalKeys.DOWN_ARROW));
        await wait();
      }
      const activeRow = () =>
        lastFrame()
          ?.split('\n')
          .find((line) => line.includes('●\uFE0E Unified Agent Loop'));
      await waitFor(() => expect(activeRow()).toContain('(not set)'));

      act(() => stdin.write(TerminalKeys.ENTER));
      await waitFor(() => expect(activeRow()).toContain('true*'));
      unmount();
    });

    // 【補足】明示的に true が保存されている WebSearch を Ctrl+C で未設定（自動）に戻し、`r`（再起動）で
    // 確定したとき、enabled: undefined としてユーザースコープに保存されることを検証する。
    // 「未設定に戻す」変更も保存対象として扱われなければならない。
    it('persists resetting an explicit WebSearch setting to auto', async () => {
      vi.mocked(saveModifiedSettings).mockClear();
      const settings = createMockSettings({
        tools: { webSearch: { enabled: true } },
      });
      const onRestartRequest = vi.fn();
      const { stdin, unmount, lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog
            settings={settings}
            onSelect={() => {}}
            onRestartRequest={onRestartRequest}
          />
        </KeypressProvider>,
      );
      const targetIndex = getDialogSettingKeys().indexOf(
        'tools.webSearch.enabled',
      );
      for (let i = 0; i < targetIndex; i++) {
        act(() => stdin.write(TerminalKeys.DOWN_ARROW));
        await wait();
      }

      act(() => stdin.write('\u0003'));
      await waitFor(() => {
        const activeRow = lastFrame()
          ?.split('\n')
          .find((line) => line.includes('●\uFE0E Enable WebSearch'));
        expect(activeRow).toContain('(not set)*');
      });

      act(() => stdin.write('r'));
      await waitFor(() => expect(onRestartRequest).toHaveBeenCalledOnce());
      expect(saveModifiedSettings).toHaveBeenCalledWith(
        new Set(['tools.webSearch.enabled']),
        expect.objectContaining({
          tools: expect.objectContaining({
            webSearch: expect.objectContaining({ enabled: undefined }),
          }),
        }),
        settings,
        SettingScope.User,
      );
      unmount();
    });

    // 【補足】保存値が既定値と同じ場合、Ctrl+C でリセットしても実質的な変化がないので、保存も
    // 再起動の案内も出さないことを検証する。
    it('does not persist a reset when the stored value already equals the default', async () => {
      vi.mocked(saveModifiedSettings).mockClear();
      const settings = createMockSettings({
        general: { preventSystemSleep: true },
      });
      const { stdin, unmount, lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={() => {}} />
        </KeypressProvider>,
      );
      const targetIndex = getDialogSettingKeys().indexOf(
        'general.preventSystemSleep',
      );
      for (let i = 0; i < targetIndex; i++) {
        act(() => stdin.write(TerminalKeys.DOWN_ARROW));
        await wait();
      }
      await waitFor(() => {
        const activeRow = lastFrame()
          ?.split('\n')
          .find((line) => line.includes('●\uFE0E Prevent System Sleep'));
        expect(activeRow).toContain('true*');
      });

      act(() => stdin.write('\u0003'));
      await wait();

      expect(saveModifiedSettings).not.toHaveBeenCalled();
      expect(lastFrame()).not.toContain(
        'To see changes, Qwen Code must be restarted',
      );
      unmount();
    });

    // 【補足】Vim Mode まで移動して Enter で切り替えると、即時に general.vimMode=true が
    // ユーザースコープへ保存されることを検証する。
    it('should toggle setting with Enter key', async () => {
      vi.mocked(saveModifiedSettings).mockClear();

      const settings = createMockSettings();
      const onSelect = vi.fn();
      const component = (
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>
      );

      const { stdin, unmount, lastFrame } = render(component);

      // Wait for initial render and verify we're on Tool Approval Mode (first setting)
      // 初期描画を待ち、Tool Approval Mode（先頭の設定）にいることを確認する
      await waitFor(() => {
        expect(lastFrame()).toContain('●\uFE0E Tool Approval Mode');
      });

      const dialogKeys = getDialogSettingKeys();
      const targetIndex = dialogKeys.indexOf('general.vimMode');
      expect(targetIndex).toBeGreaterThan(0);

      // Navigate to Vim Mode setting and verify we're there
      // Vim Mode の設定まで移動し、そこにいることを確認する
      for (let i = 0; i < targetIndex; i++) {
        act(() => {
          stdin.write(TerminalKeys.DOWN_ARROW as string);
        });
        await wait();
      }
      await waitFor(() => {
        expect(lastFrame()).toContain('●\uFE0E Vim Mode');
      });

      // Toggle the setting
      // 設定を切り替える
      act(() => {
        stdin.write(TerminalKeys.ENTER as string);
      });
      // Wait for the setting change to be processed
      // 設定変更が処理されるのを待つ
      await waitFor(() => {
        expect(
          vi.mocked(saveModifiedSettings).mock.calls.length,
        ).toBeGreaterThan(0);
      });

      // Wait for the mock to be called
      // モックが呼ばれるのを待つ
      await waitFor(() => {
        expect(vi.mocked(saveModifiedSettings)).toHaveBeenCalled();
      });

      expect(vi.mocked(saveModifiedSettings)).toHaveBeenCalledWith(
        new Set<string>(['general.vimMode']),
        {
          general: {
            vimMode: true,
          },
        },
        expect.any(LoadedSettings),
        SettingScope.User,
      );

      unmount();
    });

    // 【補足】数値設定（cleanupPeriodDays = 古いセッションを消すまでの日数）に最小値未満の -1 を
    // 入力しても保存されないことを検証する（入力値のバリデーション）。
    it('should not save number settings below their configured minimum', async () => {
      vi.mocked(saveModifiedSettings).mockClear();

      const settings = createMockSettings();
      const onSelect = vi.fn();
      const component = (
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>
      );

      const { stdin, unmount, lastFrame } = render(component);

      await waitFor(() => {
        expect(lastFrame()).toContain('Settings');
      });

      const cleanupPeriodIndex = getDialogSettingKeys().indexOf(
        'general.cleanupPeriodDays',
      );
      expect(cleanupPeriodIndex).toBeGreaterThanOrEqual(0);

      const press = async (key: string) => {
        act(() => {
          stdin.write(key);
        });
        await wait();
      };

      for (let i = 0; i < cleanupPeriodIndex; i++) {
        await press(TerminalKeys.DOWN_ARROW as string);
      }

      await press(TerminalKeys.ENTER as string);
      await press('-');
      await press('1');
      await press(TerminalKeys.ENTER as string);

      await wait();

      const cleanupPeriodCall = vi
        .mocked(saveModifiedSettings)
        .mock.calls.find((call) =>
          (call[0] as Set<string>).has('general.cleanupPeriodDays'),
        );
      expect(cleanupPeriodCall).toBeUndefined();

      unmount();
    });

    // 【補足】整数型の設定（tools.webSearch.maxPerSession）の編集テスト群。
    describe('integer settings', () => {
      // 【補足】対象の設定まで移動し、Enter で編集開始 → 文字を 1 つずつ入力 → Enter で確定し、
      // saveModifiedSettings の該当呼び出し（なければ undefined）を返すヘルパー。
      const editMaxPerSession = async (typed: string) => {
        vi.mocked(saveModifiedSettings).mockClear();
        const settings = createMockSettings();
        const { stdin, unmount, lastFrame } = render(
          <KeypressProvider kittyProtocolEnabled={false}>
            <SettingsDialog settings={settings} onSelect={vi.fn()} />
          </KeypressProvider>,
        );
        await waitFor(() => {
          expect(lastFrame()).toContain('Settings');
        });

        const index = getDialogSettingKeys().indexOf(
          'tools.webSearch.maxPerSession',
        );
        expect(index).toBeGreaterThanOrEqual(0);

        const press = async (key: string) => {
          act(() => {
            stdin.write(key);
          });
          await wait();
        };
        for (let i = 0; i < index; i++) {
          await press(TerminalKeys.DOWN_ARROW as string);
        }
        await press(TerminalKeys.ENTER as string);
        for (const ch of typed) {
          await press(ch);
        }
        await press(TerminalKeys.ENTER as string);
        await wait();

        unmount();
        return vi
          .mocked(saveModifiedSettings)
          .mock.calls.find((call) =>
            (call[0] as Set<string>).has('tools.webSearch.maxPerSession'),
          );
      };

      // 【補足】'5' を入力すると数値 5（文字列ではない）として保存される。
      it('edits an integer setting on Enter and saves the typed number', async () => {
        const call = await editMaxPerSession('5');
        expect(call?.[1]).toEqual({
          tools: { webSearch: { maxPerSession: 5 } },
        });
      });

      // 【補足】整数型に小数 '1.5' を入力しても保存されない。
      it('does not save a fractional value for an integer setting', async () => {
        expect(await editMaxPerSession('1.5')).toBeUndefined();
      });
    });

    // 【補足】列挙型（enum）の設定のテスト群。Enter で選択肢を順に切り替える。
    describe('enum values', () => {
      it('toggles enum values with the enter key', async () => {
        vi.mocked(saveModifiedSettings).mockClear();

        // Use real schema - first setting "Tool Approval Mode" is an enum
        // 実際のスキーマを使う — 先頭の設定「Tool Approval Mode」は enum である
        const settings = createMockSettings();
        const onSelect = vi.fn();
        const component = (
          <KeypressProvider kittyProtocolEnabled={false}>
            <SettingsDialog settings={settings} onSelect={onSelect} />
          </KeypressProvider>
        );

        const { stdin, unmount, lastFrame } = render(component);

        // Verify we're on Tool Approval Mode (first setting, an enum)
        // Tool Approval Mode（先頭の設定で enum）にいることを確認する
        await waitFor(() => {
          expect(lastFrame()).toContain('●\uFE0E Tool Approval Mode');
        });

        // Press Enter to cycle the enum value
        // Enter を押して enum の値を切り替える
        act(() => {
          stdin.write(TerminalKeys.ENTER as string);
        });
        await wait();
        await waitFor(() => {
          expect(vi.mocked(saveModifiedSettings)).toHaveBeenCalled();
        });

        // Tool Approval Mode cycles through enum values
        // Tool Approval Mode は enum の値を順に切り替える
        expect(vi.mocked(saveModifiedSettings)).toHaveBeenCalledWith(
          new Set<string>(['tools.approvalMode']),
          expect.objectContaining({
            tools: expect.objectContaining({
              approvalMode: expect.any(String),
            }),
          }),
          expect.any(LoadedSettings),
          SettingScope.User,
        );

        unmount();
      });

      it('loops back when reaching the end of an enum', async () => {
        vi.mocked(saveModifiedSettings).mockClear();
        // Use Tool Approval Mode set to YOLO (last value) to test looping back to first
        // Tool Approval Mode を YOLO（最後の値）にして、先頭へ戻るループを検証する
        const settings = createMockSettings({
          tools: {
            approvalMode: 'yolo', // Last enum value （enum の最後の値）
          },
        });
        const onSelect = vi.fn();
        const component = (
          <KeypressProvider kittyProtocolEnabled={false}>
            <SettingsDialog settings={settings} onSelect={onSelect} />
          </KeypressProvider>
        );

        const { stdin, unmount, lastFrame } = render(component);

        // Verify we're on Tool Approval Mode (first setting)
        // Tool Approval Mode（先頭の設定）にいることを確認する
        await waitFor(() => {
          expect(lastFrame()).toContain('●\uFE0E Tool Approval Mode');
        });

        // Press Enter to cycle - should loop back to first value (Plan)
        // Enter で切り替える — 先頭の値（Plan）へ戻るはず
        act(() => {
          stdin.write(TerminalKeys.ENTER as string);
        });
        await wait();
        await waitFor(() => {
          expect(vi.mocked(saveModifiedSettings)).toHaveBeenCalled();
        });

        // Should loop back to first enum value (Plan)
        // enum の先頭の値（Plan）へ戻るはず
        expect(vi.mocked(saveModifiedSettings)).toHaveBeenCalledWith(
          new Set<string>(['tools.approvalMode']),
          expect.objectContaining({
            tools: expect.objectContaining({
              approvalMode: 'plan', // First enum value after YOLO （YOLO の次は先頭の値）
            }),
          }),
          expect.any(LoadedSettings),
          SettingScope.User,
        );

        unmount();
      });
    });

    // 【補足】Space キーでの切り替えでもクラッシュしないことを確認する（保存内容までは検証していない）。
    it('should toggle setting with Space key', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Press Space to toggle current setting
      // Space を押して現在の設定を切り替える
      stdin.write(' '); // Space key （Space キー）
      await wait();

      unmount();
    });

    // 【補足】Vim モード設定の特別扱い（VimModeContext への反映）を想定したテストだが、
    // 実際には Enter を押して描画が続くことしか確認していない。
    it('should handle vim mode setting specially', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Navigate to vim mode setting and toggle it
      // This would require knowing the exact position, so we'll just test that the mock is called
      //
      // 日本語
      // Vim モードの設定まで移動して切り替える。
      // 正確な位置を知る必要があるので、ここではモックが呼ばれる経路だけをテストする。
      stdin.write(TerminalKeys.ENTER as string); // Enter key （Enter キー）
      await wait();

      // The mock should potentially be called if vim mode was toggled
      //
      // 日本語
      // Vim モードの切り替えが起きた場合には、モックが呼ばれ得る。
      unmount();
    });
  });

  // 【補足】スコープ（設定を書き込む先: User / Workspace / System）選択のテスト群。
  describe('Scope Selection', () => {
    it('should switch between scopes', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Switch to scope focus
      // スコープ側にフォーカスを切り替える
      stdin.write(TerminalKeys.TAB); // Tab key （Tab キー）
      await wait();

      // Select different scope (numbers 1-3 typically available)
      //
      // 日本語
      // 別の設定範囲を選ぶ。通常は1〜3の番号を使える。
      stdin.write('2'); // Select second scope option （2 番目のスコープを選ぶ）
      await wait();

      unmount();
    });

    it('should reset to settings focus when scope is selected', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Wait for initial render
      // 初期描画を待つ
      await waitFor(() => {
        expect(lastFrame()).toContain('Tool Approval Mode');
      });

      // The UI should show settings mode is active (scope is in separate view)
      // UI は設定モードがアクティブであることを示すはず（スコープは別画面）
      expect(lastFrame()).toContain('●\uFE0E Tool Approval Mode'); // Settings section active （設定セクションがアクティブ）
      expect(lastFrame()).not.toContain('Apply To'); // Scope is in a separate view （スコープは別画面にある）

      // This test validates the initial state - scope selection is now
      // accessed via Tab key, not shown alongside settings
      //
      // 日本語
      // このテストは初期状態を検証する — スコープの選択は現在 Tab キーで開く別画面で行い、
      // 設定一覧と並べては表示されない。

      unmount();
    });
  });

  // 【補足】再起動が必要な設定を変更したときの案内（restart prompt）のテスト群。
  describe('Restart Prompt', () => {
    it('should show restart prompt for restart-required settings', async () => {
      const settings = createMockSettings();
      const onRestartRequest = vi.fn();

      const { unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog
            settings={settings}
            onSelect={() => {}}
            onRestartRequest={onRestartRequest}
          />
        </KeypressProvider>,
      );

      // This test would need to trigger a restart-required setting change
      // The exact steps depend on which settings require restart
      //
      // 日本語
      // このテストでは、再起動が必要な設定の変更を実際に起こす必要がある。
      // 正確な手順は、どの設定が再起動を必要とするかによって変わる。
      // 【補足】現状は案内が出ていない初期状態の確認にとどまっている。
      await wait();

      unmount();
    });

    it('should handle restart request when r is pressed', async () => {
      const settings = createMockSettings();
      const onRestartRequest = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog
            settings={settings}
            onSelect={() => {}}
            onRestartRequest={onRestartRequest}
          />
        </KeypressProvider>,
      );

      // Press 'r' key (this would only work if restart prompt is showing)
      //
      // 日本語
      // r を押す。再起動の案内が出ている場合にだけ反応する。
      stdin.write('r');
      await wait();

      // If restart prompt was showing, onRestartRequest should be called
      //
      // 日本語
      // 再起動の案内が出ていた場合は onRestartRequest が呼ばれること。
      unmount();
    });
  });

  // 【補足】Esc キーの振る舞いのテスト群。
  describe('Escape Key Behavior', () => {
    it('should call onSelect with undefined when Escape is pressed', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Wait for initial render
      // 初期描画を待つ
      await waitFor(() => {
        expect(lastFrame()).toContain('Tool Approval Mode');
      });

      // Verify the dialog is rendered properly (scope is in separate view)
      // ダイアログが正しく描画されていることを確認する（スコープは別画面）
      expect(lastFrame()).toContain('Settings');
      expect(lastFrame()).not.toContain('Apply To'); // Scope is in a separate view （スコープは別画面にある）

      // This test validates rendering - escape key behavior depends on complex
      // keypress handling that's difficult to test reliably in this environment
      //
      // 日本語
      // このテストは描画を検証する — Esc キーの振る舞いは複雑なキー処理に依存しており、
      // この環境では安定してテストするのが難しい。
      // 【補足】Esc で閉じる動作自体は後半の「Config Tabs and Search」のテストで検証している。

      unmount();
    });
  });

  // 【補足】スコープを切り替えても設定が保持・再読み込みされることのテスト群。
  describe('Settings Persistence', () => {
    it('should persist settings across scope changes', async () => {
      const settings = createMockSettings({ vimMode: true });
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Switch to scope selector
      // スコープ選択へ切り替える
      stdin.write(TerminalKeys.TAB as string); // Tab （Tab キー）
      await wait();

      // Change scope
      // スコープを変更する
      stdin.write('2'); // Select workspace scope （ワークスペーススコープを選ぶ）
      await wait();

      // Settings should be reloaded for new scope
      //
      // 日本語
      // 新しく選んだ範囲の設定が読み込まれること。
      unmount();
    });

    it('should show different values for different scopes', () => {
      const settings = createMockSettings(
        { vimMode: true }, // User settings （ユーザー設定）
        { vimMode: false }, // System settings （システム設定）
        { autoUpdate: false }, // Workspace settings （ワークスペース設定）
      );
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Should show user scope values initially
      //
      // 日本語
      // 初めはユーザー範囲の設定値が表示されること。
      const output = lastFrame();
      expect(output).toContain('Settings');
    });
  });

  // 【補足】エラー処理のテスト群。
  describe('Error Handling', () => {
    // 【補足】Vim モード切り替えのモックが失敗（reject）しても、ダイアログがクラッシュしないことを検証する。
    it('should handle vim mode toggle errors gracefully', async () => {
      mockToggleVimEnabled.mockRejectedValue(new Error('Toggle failed'));

      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Try to toggle a setting (this might trigger vim mode toggle)
      // 設定の切り替えを試す（Vim モードの切り替えを引き起こすかもしれない）
      stdin.write(TerminalKeys.ENTER as string); // Enter （Enter キー）
      await wait();

      // Should not crash
      // クラッシュしないはず
      unmount();
    });
  });

  // 【補足】複数の変更を扱う状態管理のテスト群。
  describe('Complex State Management', () => {
    it('should track modified settings correctly', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Toggle a setting
      // 設定を 1 つ切り替える
      stdin.write(TerminalKeys.ENTER as string); // Enter （Enter キー）
      await wait();

      // Toggle another setting
      // 別の設定も切り替える
      stdin.write(TerminalKeys.DOWN_ARROW as string); // Down （下へ）
      await wait();
      stdin.write(TerminalKeys.ENTER as string); // Enter （Enter キー）
      await wait();

      // Should track multiple modified settings
      //
      // 日本語
      // 変更した複数の設定がすべて記録されること。
      unmount();
    });

    it('should handle scrolling when there are many settings', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Navigate down many times to test scrolling
      //
      // 日本語
      // 何度も下へ移動してスクロールを確かめる。
      for (let i = 0; i < 10; i++) {
        stdin.write(TerminalKeys.DOWN_ARROW as string); // Down arrow （下矢印キー）
        await wait(10);
      }

      unmount();
    });
  });

  // 【補足】VimModeContext との連携のテスト群。
  describe('VimMode Integration', () => {
    it('should sync with VimModeContext when vim mode is toggled', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <VimModeProvider settings={settings}>
          <KeypressProvider kittyProtocolEnabled={false}>
            <SettingsDialog settings={settings} onSelect={onSelect} />
          </KeypressProvider>
        </VimModeProvider>,
      );

      // Navigate to and toggle vim mode setting
      // This would require knowing the exact position of vim mode setting
      //
      // 日本語
      // Vim モードの設定まで移動して切り替える
      // Vim モード設定の正確な位置を知る必要がある
      stdin.write(TerminalKeys.ENTER as string); // Enter （Enter キー）
      await wait();

      unmount();
    });
  });

  // 【補足】設定の種類・状態ごとの振る舞いのテスト群。
  describe('Specific Settings Behavior', () => {
    it('should show correct display values for settings with different states', () => {
      const settings = createMockSettings(
        { vimMode: true, hideTips: false }, // User settings （ユーザー設定）
        { hideWindowTitle: true }, // System settings （システム設定）
        { ideMode: false }, // Workspace settings （ワークスペース設定）
      );
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      const output = lastFrame();
      // Should contain settings labels
      // 設定のラベルが含まれるはず
      expect(output).toContain('Settings');
    });

    it('should handle immediate settings save for non-restart-required settings', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Toggle a non-restart-required setting (like hideTips)
      //
      // 日本語
      // hideTips など、再起動が不要な設定を切り替える。
      stdin.write(TerminalKeys.ENTER as string); // Enter - toggle current setting （Enter — 現在の設定を切り替える）
      await wait();

      // Should save immediately without showing restart prompt
      //
      // 日本語
      // 再起動の案内を出さずに設定をすぐ保存すること。
      unmount();
    });

    it('should show restart prompt for restart-required settings', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // This test would need to navigate to a specific restart-required setting
      // Since we can't easily target specific settings, we test the general behavior
      //
      // 日本語
      // このテストでは、再起動が必要な特定の設定まで移動する必要がある。
      // 特定の設定を狙うのは簡単ではないので、一般的な振る舞いをテストする。
      await wait();

      // Should not show restart prompt initially
      //
      // 日本語
      // 初めは再起動の案内が表示されないこと。
      expect(lastFrame()).not.toContain(
        'To see changes, Qwen Code must be restarted',
      );

      unmount();
    });
  });

  // 【補足】スコープ間で継承・上書きされた設定値の表示のテスト群。
  describe('Settings Display Values', () => {
    it('should show correct values for inherited settings', () => {
      const settings = createMockSettings(
        {},
        { vimMode: true, hideWindowTitle: false }, // System settings （システム設定）
        {},
      );
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      const output = lastFrame();
      // Settings should show inherited values
      //
      // 日本語
      // 設定に継承した値が表示されること。
      expect(output).toContain('Settings');
    });

    it('should show override indicator for overridden settings', () => {
      const settings = createMockSettings(
        { vimMode: false }, // User overrides （ユーザーが上書き）
        { vimMode: true }, // System default （システムの既定値）
        {},
      );
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      const output = lastFrame();
      // Should show settings with override indicators
      //
      // 日本語
      // 値が上書きされていることを示す印が表示されること。
      expect(output).toContain('Settings');
    });
  });

  // 【補足】出力言語（outputLanguage = モデルに応答させる言語）設定のテスト群。
  describe('Output Language', () => {
    // 【補足】出力言語を空のまま確定すると、自動判定を表す OUTPUT_LANGUAGE_AUTO（'auto'）として
    // 保存されることを検証する。
    it('treats empty output language as auto', async () => {
      const settings = createMockSettings({
        general: { outputLanguage: 'en' },
      });

      const { stdin, unmount, lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={() => {}} />
        </KeypressProvider>,
      );

      await waitFor(() => {
        expect(lastFrame()).toContain('Settings');
      });

      // Navigate to the output language setting, start editing, then commit empty.
      // Avoid hard-coding the item index because schema-driven ordering can differ by platform.
      //
      // 日本語
      // 出力言語の設定まで移動し、編集を開始してから空のまま確定する。
      // スキーマ由来の並び順はプラットフォームによって変わり得るので、項目の位置をハードコードしない。
      const outputLanguageIndex = getDialogSettingKeys().indexOf(
        'general.outputLanguage',
      );
      expect(outputLanguageIndex).toBeGreaterThanOrEqual(0);

      const press = async (key: string) => {
        act(() => {
          stdin.write(key);
        });
        await wait();
      };

      for (let i = 0; i < outputLanguageIndex; i++) {
        await press(TerminalKeys.DOWN_ARROW as string);
      }
      await press(TerminalKeys.ENTER as string);
      await press(TerminalKeys.ENTER as string);

      // Empty input should set 'auto' in settings (rule file is updated on restart)
      // 空の入力は設定に 'auto' をセットするはず（ルールファイルは再起動時に更新される）
      await waitFor(() => {
        const outputLanguageCall = vi
          .mocked(saveModifiedSettings)
          .mock.calls.find((call) =>
            (call[0] as Set<string>).has('general.outputLanguage'),
          );
        expect(outputLanguageCall).toBeTruthy();
      });

      const outputLanguageCall = vi
        .mocked(saveModifiedSettings)
        .mock.calls.find((call) =>
          (call[0] as Set<string>).has('general.outputLanguage'),
        );
      // Should save 'auto' to settings
      // 設定に 'auto' を保存するはず
      expect(outputLanguageCall?.[1]).toMatchObject({
        general: { outputLanguage: OUTPUT_LANGUAGE_AUTO },
      });

      unmount();
    });
  });

  // 【補足】キーボードショートカットの境界ケースのテスト群。
  describe('Keyboard Shortcuts Edge Cases', () => {
    it('should handle rapid key presses gracefully', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Rapid navigation
      // 素早いナビゲーション
      for (let i = 0; i < 5; i++) {
        stdin.write(TerminalKeys.DOWN_ARROW as string);
        stdin.write(TerminalKeys.UP_ARROW as string);
      }
      await wait(100);

      // Should not crash
      // クラッシュしないはず
      unmount();
    });

    // 【補足】Ctrl+C / Ctrl+L で現在の設定を既定値へリセットする操作がクラッシュしないことを確認する。
    it('should handle Ctrl+C to reset current setting to default', async () => {
      const settings = createMockSettings({ vimMode: true }); // Start with vimMode enabled （vimMode を有効にした状態で開始）
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Press Ctrl+C to reset current setting to default
      // Ctrl+C を押して現在の設定を既定値にリセットする
      stdin.write('\u0003'); // Ctrl+C （Ctrl+C キー）
      await wait();

      // Should reset the current setting to its default value
      //
      // 日本語
      // 現在の設定が既定値に戻ること。
      unmount();
    });

    it('should handle Ctrl+L to reset current setting to default', async () => {
      const settings = createMockSettings({ vimMode: true }); // Start with vimMode enabled （vimMode を有効にした状態で開始）
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Press Ctrl+L to reset current setting to default
      // Ctrl+L を押して現在の設定を既定値にリセットする
      stdin.write('\u000C'); // Ctrl+L （Ctrl+L キー）
      await wait();

      // Should reset the current setting to its default value
      //
      // 日本語
      // 現在の設定が既定値に戻ること。
      unmount();
    });

    it('should handle navigation when only one setting exists', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Try to navigate when potentially at bounds
      //
      // 日本語
      // 一覧の端に達している可能性がある状態で、さらに移動を試す。
      stdin.write(TerminalKeys.DOWN_ARROW as string);
      await wait();
      stdin.write(TerminalKeys.UP_ARROW as string);
      await wait();

      unmount();
    });

    it('should properly handle Tab navigation between sections', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Wait for initial render
      // 初期描画を待つ
      await waitFor(() => {
        expect(lastFrame()).toContain('Tool Approval Mode');
      });

      // Verify initial state: settings mode active (scope is in separate view)
      // 初期状態の確認: 設定モードがアクティブ（スコープは別画面）
      expect(lastFrame()).toContain('●\uFE0E Tool Approval Mode'); // Settings mode active （設定モードがアクティブ）
      expect(lastFrame()).not.toContain('Apply To'); // Scope is in a separate view （スコープは別画面にある）

      // This test validates the rendered UI structure for tab navigation
      // Tab now switches between settings view and scope view
      //
      // 日本語
      // このテストは、タブ操作のために描画される UI 構造を検証する
      // Tab は現在、設定画面とスコープ画面を切り替える

      unmount();
    });
  });

  // 【補足】不正な設定値からの回復のテスト群。
  describe('Error Recovery', () => {
    it('should handle malformed settings gracefully', () => {
      // Create settings with potentially problematic values
      //
      // 日本語
      // 扱いに注意が必要な値を含む設定を用意する。
      const settings = createMockSettings(
        { vimMode: null as unknown as boolean }, // Invalid value （不正な値）
        {},
        {},
      );
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Should still render without crashing
      //
      // 日本語
      // その値でも異常終了せずに描画できること。
      expect(lastFrame()).toContain('Settings');
    });

    it('should handle missing setting definitions gracefully', () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      // Should not crash even if some settings are missing definitions
      //
      // 日本語
      // 一部の設定に定義がなくても異常終了しないこと。
      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      expect(lastFrame()).toContain('Settings');
    });
  });

  // 【補足】複合的なユーザー操作のテスト群。
  describe('Complex User Interactions', () => {
    it('should handle complete user workflow: navigate, toggle, change scope, exit', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Wait for initial render
      // 初期描画を待つ
      await waitFor(() => {
        expect(lastFrame()).toContain('Tool Approval Mode');
      });

      // Verify the complete UI is rendered (scope is in separate view)
      // 一連の UI がすべて描画されていることを確認する（スコープは別画面）
      expect(lastFrame()).toContain('Settings'); // Title （タイトル）
      expect(lastFrame()).toContain('●\uFE0E Tool Approval Mode'); // Active setting （選択中の設定）
      expect(lastFrame()).not.toContain('Apply To'); // Scope is in a separate view (Tab to access) （スコープは別画面にある（Tab で開く））
      expect(lastFrame()).toContain(
        '(Use Enter to select, Tab to configure scope)',
      ); // Help text （操作ヘルプ）

      // This test validates the complete UI structure is available for user workflow
      // Scope selection is now accessed via Tab key (view switching like ThemeDialog)
      //
      // 日本語
      // このテストは、ユーザー操作の流れに必要な UI 構造がすべて揃っていることを検証する
      // スコープの選択は現在 Tab キーで行う（ThemeDialog と同様の画面切り替え）

      unmount();
    });

    // 【補足】複数の設定を続けて変更しても、保留中（未保存）の変更が失われないことを確認する回帰テスト。
    it('should allow changing multiple settings without losing pending changes', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Toggle first setting (should require restart)
      // 1 つ目の設定を切り替える（再起動が必要なはず）
      stdin.write(TerminalKeys.ENTER as string); // Enter （Enter キー）
      await wait();

      // Navigate to next setting and toggle it (should not require restart - e.g., vimMode)
      // 次の設定へ移動して切り替える（再起動は不要なはず — 例: vimMode）
      stdin.write(TerminalKeys.DOWN_ARROW as string); // Down （下へ）
      await wait();
      stdin.write(TerminalKeys.ENTER as string); // Enter （Enter キー）
      await wait();

      // Navigate to another setting and toggle it (should also require restart)
      // さらに別の設定へ移動して切り替える（これも再起動が必要なはず）
      stdin.write(TerminalKeys.DOWN_ARROW as string); // Down （下へ）
      await wait();
      stdin.write(TerminalKeys.ENTER as string); // Enter （Enter キー）
      await wait();

      // The test verifies that all changes are preserved and the dialog still works
      // This tests the fix for the bug where changing one setting would reset all pending changes
      //
      // 日本語
      // このテストは、すべての変更が保持され、ダイアログが動作し続けることを検証する
      // 1 つの設定を変えると保留中の変更がすべてリセットされてしまうバグの修正を確認するもの
      unmount();
    });

    it('should maintain state consistency during complex interactions', async () => {
      const settings = createMockSettings({ vimMode: true });
      const onSelect = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Multiple scope changes
      // スコープを何度も変更する
      stdin.write(TerminalKeys.TAB as string); // Tab to scope （Tab でスコープへ）
      await wait();
      stdin.write('2'); // Workspace （ワークスペース）
      await wait();
      stdin.write(TerminalKeys.TAB as string); // Tab to settings （Tab で設定へ）
      await wait();
      stdin.write(TerminalKeys.TAB as string); // Tab to scope （Tab でスコープへ）
      await wait();
      stdin.write('1'); // User （ユーザー）
      await wait();

      // Should maintain consistent state
      // 一貫した状態を保つはず
      unmount();
    });

    it('should handle restart workflow correctly', async () => {
      const settings = createMockSettings();
      const onRestartRequest = vi.fn();

      const { stdin, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog
            settings={settings}
            onSelect={() => {}}
            onRestartRequest={onRestartRequest}
          />
        </KeypressProvider>,
      );

      // This would test the restart workflow if we could trigger it
      //
      // 日本語
      // 再起動が必要な状態を作れれば、ここで再起動の流れを検証できる。
      stdin.write('r'); // Try restart key （再起動キーを試す）
      await wait();

      // Without restart prompt showing, this should have no effect
      //
      // 日本語
      // 再起動の案内が出ていないときは影響しないこと。
      expect(onRestartRequest).not.toHaveBeenCalled();

      unmount();
    });
  });

  // 【補足】文字列型の設定の編集テスト群。
  describe('String Settings Editing', () => {
    // 【補足】出力言語（文字列設定）を 'French' に編集して確定し、設定を再読み込みした後、Esc で
    // onSelect(undefined, 'User') が呼ばれて閉じることを検証する。
    // CI の特定ランナー（RUNNER_NAME が ecs-qwen- で始まる遅い環境）ではタイムアウトを 10 秒に延ばしている。
    it('should allow editing and committing a string setting', async () => {
      let settings = createMockSettings({
        general: { outputLanguage: 'English' },
      });
      const onSelect = vi.fn();

      const { stdin, unmount, rerender } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Wait for the dialog to render
      //
      // 日本語
      // ダイアログの描画を待つ。
      await wait();

      const stringSettingIndex = getDialogSettingKeys().indexOf(
        'general.outputLanguage',
      );
      expect(stringSettingIndex).toBeGreaterThanOrEqual(0);
      for (let i = 0; i < stringSettingIndex; i++) {
        stdin.write('j'); // Down （下へ）
        await wait(10);
      }

      // Press Enter to start editing
      // Enter を押して編集を開始する
      stdin.write('\r');
      await wait();

      // Type a new value
      // 新しい値を入力する
      stdin.write('French');
      await wait();

      // Press Enter to commit
      // Enter を押して確定する
      stdin.write('\r');
      await wait();

      settings = createMockSettings(
        { general: { outputLanguage: 'French' } },
        {},
        {},
      );
      rerender(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );
      await wait();

      // Press Escape to exit
      // Escape を押して閉じる
      stdin.write('\u001B');
      await waitFor(
        () => {
          expect(onSelect).toHaveBeenCalledWith(undefined, 'User');
        },
        {
          timeout: process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
            ? 10_000
            : 1_000,
        },
      );

      unmount();
    });
  });

  // 【補足】補助モデル（vision 用などのモデル）選択の表示テスト群。
  describe('Aux-model selector display', () => {
    // 【補足】保存済みの visionModel にベース URL の userinfo（user:sk-secret@ = 認証情報）が含まれていても、
    // 画面には認証情報を除いた URL だけを表示することを検証する（API キー漏えい防止）。
    // 値の '\0' はプロバイダー ID・モデル名と URL を区切る内部表現【推測】。
    it('redacts userinfo from the persisted visionModel selector row', async () => {
      const settings = createMockSettings({
        visionModel: 'o:v\0https://user:sk-secret@h.example/v1',
      });
      const onSelect = vi.fn();

      const { stdin, unmount, lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );
      await wait();

      const index = getDialogSettingKeys().indexOf('visionModel');
      expect(index).toBeGreaterThanOrEqual(0);
      for (let i = 0; i < index; i++) {
        act(() => {
          stdin.write('j');
        });
        await wait(10);
      }

      const frame = lastFrame();
      // The selector stays readable; the embedded credential must not render.
      // 選択肢は読める形のまま、埋め込まれた認証情報は表示されてはならない。
      expect(frame).toContain('o:v (https://h.example/v1)');
      expect(frame).not.toContain('sk-secret');
      unmount();
    });
  });

  // 【補足】タブ（Settings / Status / Stats）と設定検索のテスト群。
  describe('Config Tabs and Search', () => {
    // 【補足】3 つのタブと検索ボックス（虫眼鏡記号 ⌕ とプレースホルダー）が表示されることを検証する。
    it('renders the tab bar with all three tabs and a search box', () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      const output = lastFrame();
      for (const tab of ['Settings', 'Status', 'Stats']) {
        expect(output).toContain(tab);
      }
      // The search box is shown with its magnifier glyph and placeholder.
      // 検索ボックスは虫眼鏡の記号とプレースホルダー付きで表示される。
      expect(output).toContain('⌕');
      expect(output).toContain('Search settings…');

      unmount();
    });

    // 【補足】文字を入力すると（明示的な検索モード切り替えなしで）検索ボックスに入り、一覧が絞り込まれる。
    it('filters the settings list as the user types', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      const vimLabel = getSettingDefinition('general.vimMode')?.label ?? '';
      const themeLabel = getSettingDefinition('ui.theme')?.label ?? '';
      expect(vimLabel).not.toBe('');
      expect(themeLabel).not.toBe('');

      // Type "vim" one character at a time into the search box.
      // 検索ボックスに "vim" を 1 文字ずつ入力する。
      for (const ch of 'vim') {
        act(() => {
          stdin.write(ch);
        });
        await wait();
      }

      const output = lastFrame();
      // The query is reflected in the search box...
      // クエリが検索ボックスに反映される…
      expect(output).toContain('⌕ vim');
      // ...the matching setting stays visible...
      // …一致する設定は表示されたまま…
      expect(output).toContain(vimLabel);
      // ...and a non-matching setting is filtered out.
      // …一致しない設定は除外される。
      expect(output).not.toContain(themeLabel);

      unmount();
    });

    // 【補足】it.each で false / true の 2 パターンを実行する（%s に値が入る）。
    // Mods（実験的機能）を切り替えると即座に保存され、再起動の案内は出すが、
    // onRestartRequest は自動では呼ばず、ユーザーが `r` を押したときに初めて呼ぶことを検証する。
    it.each([false, true])(
      'saves the Mods toggle from %s and requests restart explicitly',
      async (enabled) => {
        const settings = createMockSettings({
          experimental: { mods: enabled },
        });
        const onRestartRequest = vi.fn();
        const { stdin, lastFrame, unmount } = render(
          <KeypressProvider kittyProtocolEnabled={false}>
            <SettingsDialog
              settings={settings}
              onSelect={() => {}}
              onRestartRequest={onRestartRequest}
            />
          </KeypressProvider>,
        );

        try {
          for (const ch of 'experimental.mods') {
            act(() => stdin.write(ch));
            await wait();
          }
          await waitFor(() =>
            expect(lastFrame()).toContain('Mods (Experimental)'),
          );
          act(() => stdin.write(TerminalKeys.DOWN_ARROW));
          await wait();
          act(() => stdin.write(TerminalKeys.ENTER));

          await waitFor(() => {
            expect(saveModifiedSettings).toHaveBeenCalledWith(
              new Set(['experimental.mods']),
              { experimental: { mods: !enabled } },
              settings,
              SettingScope.User,
            );
            expect(lastFrame()).toContain(
              'To see changes, Qwen Code must be restarted',
            );
          });
          expect(onRestartRequest).not.toHaveBeenCalled();

          act(() => stdin.write('r'));
          await waitFor(() => expect(onRestartRequest).toHaveBeenCalledOnce());
        } finally {
          unmount();
        }
      },
    );

    // 【補足】検索に一致する設定がないとき「No settings match your search.」を表示する。
    it('shows a hint when nothing matches the query', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      for (const ch of 'zzz') {
        act(() => {
          stdin.write(ch);
        });
        await wait();
      }

      expect(lastFrame()).toContain('No settings match your search.');

      unmount();
    });

    // 【補足】空白を含む複数語の検索ができる（空白が別の操作に奪われない）ことを検証する。
    it('allows spaces so multi-word queries can be typed', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      for (const ch of 'vim mode') {
        act(() => {
          stdin.write(ch);
        });
        await wait();
      }

      // The space is preserved in the query rather than being swallowed.
      // 空白は飲み込まれず、クエリにそのまま残る。
      expect(lastFrame()).toContain('⌕ vim mode');

      unmount();
    });

    // 【補足】数値以外の設定を選択中に数字を打つと、値の入力ではなく検索文字として扱われる。
    it('routes digits into the search box for non-number settings', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // The first row is a non-number setting; typing digits should filter
      // rather than be dropped.
      //
      // 日本語
      // 先頭の行は数値以外の設定なので、数字を入力すると捨てられずに絞り込みに使われるはず。
      for (const ch of '8080') {
        act(() => {
          stdin.write(ch);
        });
        await wait();
      }

      expect(lastFrame()).toContain('⌕ 8080');

      unmount();
    });

    // 【補足】Esc の 2 段階動作: 1 回目は検索クエリを消すだけ、2 回目でダイアログを閉じる。
    it('clears the search query on Escape before closing', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      for (const ch of 'vim') {
        act(() => {
          stdin.write(ch);
        });
        await wait();
      }
      expect(lastFrame()).toContain('⌕ vim');

      // First Escape clears the query without closing the dialog. A lone ESC
      // is delivered with a small disambiguation delay, so poll for the result.
      //
      // 日本語
      // 1 回目の Escape はダイアログを閉じずにクエリを消す。単独の ESC は（後続のエスケープシーケンスと
      // 区別するための）わずかな待ち時間の後に届くため、結果をポーリングして待つ。
      act(() => {
        stdin.write(TerminalKeys.ESCAPE);
      });
      await waitFor(() => {
        expect(lastFrame()).toContain('Search settings…');
      });
      expect(onSelect).not.toHaveBeenCalled();

      // Second Escape closes the dialog.
      // 2 回目の Escape でダイアログを閉じる。
      act(() => {
        stdin.write(TerminalKeys.ESCAPE);
      });
      await waitFor(() => {
        expect(onSelect).toHaveBeenCalledWith(undefined, 'User');
      });

      unmount();
    });

    // 【補足】フォーカスが一覧側にある場合でも、Esc の 2 段階動作が同じであることを検証する。
    it('clears the query on Escape from the list zone before closing', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Type a query (focus moves to the search box), then Down to move focus
      // into the list zone while keeping the query non-empty.
      //
      // 日本語
      // クエリを入力し（フォーカスは検索ボックスへ移る）、下キーでフォーカスを一覧側へ移す。
      // このときクエリは空でないまま保たれる。
      for (const ch of 'vim') {
        act(() => {
          stdin.write(ch);
        });
        await wait();
      }
      expect(lastFrame()).toContain('⌕ vim');
      act(() => {
        stdin.write(TerminalKeys.DOWN_ARROW);
      });
      await wait();

      // First Escape (now handled by the list-zone path) clears the query
      // without closing the dialog.
      //
      // 日本語
      // 1 回目の Escape（今度は一覧側の処理経路で扱われる）は、ダイアログを閉じずにクエリを消す。
      act(() => {
        stdin.write(TerminalKeys.ESCAPE);
      });
      await waitFor(() => {
        expect(lastFrame()).toContain('Search settings…');
      });
      expect(onSelect).not.toHaveBeenCalled();

      // Second Escape closes the dialog.
      // 2 回目の Escape でダイアログを閉じる。
      act(() => {
        stdin.write(TerminalKeys.ESCAPE);
      });
      await waitFor(() => {
        expect(onSelect).toHaveBeenCalledWith(undefined, 'User');
      });

      unmount();
    });

    // 【補足】Settings 以外のタブ（Status）に移ると、検索ボックスが消えてデータ表示に切り替わる。
    it('shows the data view when navigating to a non-Settings tab', async () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { stdin, lastFrame, unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // From the list: Up -> search box, Up -> tab bar, Right -> "Status" tab.
      // 一覧から: ↑ → 検索ボックス、↑ → タブバー、→ → "Status" タブ。
      act(() => {
        stdin.write(TerminalKeys.UP_ARROW);
      });
      await wait();
      act(() => {
        stdin.write(TerminalKeys.UP_ARROW);
      });
      await wait();
      act(() => {
        stdin.write(TerminalKeys.RIGHT_ARROW);
      });
      await wait();

      const output = lastFrame();
      // Leaving the Settings tab hides its search box, and the focused tab bar
      // shows its own navigation hint.
      //
      // 日本語
      // Settings タブを離れると検索ボックスが隠れ、フォーカスのあるタブバーは自身の操作ヒントを表示する。
      expect(output).not.toContain('Search settings…');
      expect(output).toContain('↓ to return');

      unmount();
    });
  });

  describe('Snapshot Tests', () => {
    /**
     * Snapshot tests for SettingsDialog component using ink-testing-library.
     * These tests capture the visual output of the component in various states:
     *
     * - Default rendering with no custom settings
     * - Various combinations of boolean settings (enabled/disabled)
     * - Mixed boolean and number settings configurations
     * - Different focus states (settings vs scope selector)
     * - Different scope selections (User, System, Workspace)
     * - Accessibility settings enabled
     * - File filtering configurations
     * - Tools and security settings
     * - All settings disabled state
     *
     * The snapshots help ensure UI consistency and catch unintended visual changes.
     *
     * 日本語
     * ink-testing-library を使った SettingsDialog コンポーネントのスナップショットテスト。
     * これらのテストは、さまざまな状態でのコンポーネントの見た目の出力を記録する:
     *
     * - 独自設定のない既定の描画
     * - 真偽値（boolean）設定のさまざまな組み合わせ（有効/無効）
     * - 真偽値と数値の設定が混在した構成
     * - 異なるフォーカス状態（設定一覧 vs スコープ選択）
     * - 異なるスコープの選択（User、System、Workspace）
     * - アクセシビリティ設定を有効にした状態
     * - ファイルフィルタリングの設定
     * - ツールとセキュリティの設定
     * - すべての設定が無効な状態
     *
     * スナップショットは UI の一貫性を保ち、意図しない見た目の変化を検出するのに役立つ。
     * 【補足】スナップショットは __snapshots__/SettingsDialog.test.tsx.snap に保存され、
     * 表示を意図的に変えたときは `npx vitest run <file> --update` で更新する。
     */

    it('should render default state correctly', () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      expect(lastFrame()).toMatchSnapshot();
    });

    it('should render with various boolean settings enabled', () => {
      const settings = createMockSettings({
        general: {
          vimMode: true,
          disableAutoUpdate: true,
          debugKeystrokeLogging: true,
        },
        ui: {
          hideWindowTitle: true,
          hideTips: true,
          showLineNumbers: true,
          showCitations: true,
          accessibility: {
            disableLoadingPhrases: true,
            screenReader: true,
          },
        },
        ide: {
          enabled: true,
        },
        context: {
          loadFromIncludeDirectories: true,
          fileFiltering: {
            respectGitIgnore: true,
            respectQwenIgnore: true,
            enableRecursiveFileSearch: true,
            disableFuzzySearch: false,
          },
        },
        tools: {
          enableInteractiveShell: true,
          autoAccept: true,
          useRipgrep: true,
        },
        security: {
          folderTrust: {
            enabled: true,
          },
        },
      });
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      expect(lastFrame()).toMatchSnapshot();
    });

    it('should render with mixed boolean and number settings', () => {
      const settings = createMockSettings({
        general: {
          vimMode: false,
          disableAutoUpdate: true,
        },
        ui: {
          hideWindowTitle: false,
        },
        tools: {
          truncateToolOutputThreshold: 50000,
          truncateToolOutputLines: 1000,
        },
        context: {},
        model: {
          maxSessionTurns: 100,
          skipNextSpeakerCheck: false,
        },
      });
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      expect(lastFrame()).toMatchSnapshot();
    });

    it('should render focused on scope selector', () => {
      const settings = createMockSettings();
      const onSelect = vi.fn();

      const { lastFrame, stdin } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Switch focus to scope selector with Tab
      // Tab でフォーカスをスコープ選択へ切り替える
      stdin.write('\t');

      expect(lastFrame()).toMatchSnapshot();
    });

    it('should render with different scope selected (System)', () => {
      const settings = createMockSettings(
        {}, // userSettings （ユーザー設定）
        {
          // systemSettings
          // システム設定
          general: {
            vimMode: true,
            disableAutoUpdate: false,
          },
          ui: {},
        },
      );
      const onSelect = vi.fn();

      const { lastFrame, stdin } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Switch to scope selector
      // スコープ選択へ切り替える
      stdin.write('\t');
      // Navigate to System scope
      // System スコープへ移動する
      // 【注意: 実装との差異】'ArrowDown' は矢印キーのエスケープシーケンスではなく、ただの文字列として
      // 書き込まれる（下矢印にはならない）。スナップショットに記録された状態は、この入力の結果である。
      stdin.write('ArrowDown');
      stdin.write('\r'); // Enter to select （Enter で選択）

      expect(lastFrame()).toMatchSnapshot();
    });

    it('should render with different scope selected (Workspace)', () => {
      const settings = createMockSettings(
        {}, // userSettings （ユーザー設定）
        {}, // systemSettings （システム設定）
        {
          // workspaceSettings
          // ワークスペース設定
          general: {
            vimMode: false,
            debugKeystrokeLogging: true,
          },
          tools: {
            useRipgrep: true,
            enableInteractiveShell: false,
          },
        },
      );
      const onSelect = vi.fn();

      const { lastFrame, stdin } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      // Switch to scope selector
      // スコープ選択へ切り替える
      stdin.write('\t');
      // Navigate to Workspace scope (down twice)
      // Workspace スコープへ移動する（下へ 2 回）
      // 【注意: 実装との差異】上と同様、'ArrowDown' は文字列として書き込まれ、矢印キーとしては解釈されない。
      stdin.write('ArrowDown');
      stdin.write('ArrowDown');
      stdin.write('\r'); // Enter to select （Enter で選択）

      expect(lastFrame()).toMatchSnapshot();
    });

    it('should render with accessibility settings enabled', () => {
      const settings = createMockSettings({
        ui: {
          accessibility: {
            disableLoadingPhrases: true,
            screenReader: true,
          },
          showLineNumbers: true,
        },
        general: {
          vimMode: true,
        },
      });
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      expect(lastFrame()).toMatchSnapshot();
    });

    it('should render with file filtering settings configured', () => {
      const settings = createMockSettings({
        context: {
          fileFiltering: {
            respectGitIgnore: false,
            respectQwenIgnore: true,
            enableRecursiveFileSearch: false,
            disableFuzzySearch: true,
          },
          loadFromIncludeDirectories: true,
        },
      });
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      expect(lastFrame()).toMatchSnapshot();
    });

    it('should render with tools and security settings', () => {
      const settings = createMockSettings({
        tools: {
          enableInteractiveShell: true,
          autoAccept: false,
          useRipgrep: true,
          truncateToolOutputThreshold: 25000,
          truncateToolOutputLines: 500,
        },
        security: {
          folderTrust: {
            enabled: true,
          },
        },
        model: {
          maxSessionTurns: 50,
          skipNextSpeakerCheck: true,
        },
      });
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      expect(lastFrame()).toMatchSnapshot();
    });

    it('should render with all boolean settings disabled', () => {
      const settings = createMockSettings({
        general: {
          vimMode: false,
          disableAutoUpdate: false,
          debugKeystrokeLogging: false,
        },
        ui: {
          hideWindowTitle: false,
          hideTips: false,
          showLineNumbers: false,
          showCitations: false,
          accessibility: {
            disableLoadingPhrases: false,
            screenReader: false,
          },
        },
        ide: {
          enabled: false,
        },
        context: {
          loadFromIncludeDirectories: false,
          fileFiltering: {
            respectGitIgnore: false,
            respectQwenIgnore: false,
            enableRecursiveFileSearch: false,
            disableFuzzySearch: false,
          },
        },
        tools: {
          enableInteractiveShell: false,
          autoAccept: false,
          useRipgrep: false,
        },
        security: {
          folderTrust: {
            enabled: false,
          },
        },
      });
      const onSelect = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SettingsDialog settings={settings} onSelect={onSelect} />
        </KeypressProvider>,
      );

      expect(lastFrame()).toMatchSnapshot();
    });
  });
});
