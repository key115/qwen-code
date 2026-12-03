/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  onTestFinished,
} from 'vitest';
import { cleanup } from 'ink-testing-library';
import { HookEventName } from '@qwen-code/qwen-code-core';
import { HooksManagementDialog } from './HooksManagementDialog.js';
import { renderWithProviders } from '../../../test-utils/render.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import { loadSettings, SettingScope } from '../../../config/settings.js';
import type { Key } from '../../contexts/KeypressContext.js';
import { DISPLAY_HOOK_EVENTS } from './constants.js';

// 【補足】このファイルの役割:
// /hooks コマンドで開くフック管理ダイアログ本体（HooksManagementDialog.tsx）の結合テスト。
// ダイアログは「イベント一覧 → マッチャー一覧 → フック一覧 → フック詳細」と画面を積み重ねる
// ナビゲーションスタックを持ち、Enter で進み Esc で戻る。ここでは
// - 読み込み中表示と、読み込み中でも Esc で閉じられること
// - フック定義は設定ファイルを読み直さず、セッション中の設定（useSettings）から取ること
// - disableAllHooks 時は無効化案内の画面になること
// - マッチャーあり/なしイベントでの画面遷移、未対応形式のフックを「skipped」と表示すること
// - プロジェクト（ワークスペース）のフックが未承認・拒否・フォルダー未信頼のとき disabled と示すこと
// を検証する。キー入力は useKeypress をモック化し、登録されたハンドラーを直接呼んで再現する。

vi.mock('../../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

// 【補足】vi.mocked() は、モック化済みの関数に「モック用の型」を付けて返すだけのヘルパー
// （実行時は同じ関数）。mock.calls や mockReturnValue を型安全に使うために包んでいる。
// keypressHandler には、コンポーネントが最後に登録したキー入力ハンドラーを保存する。
const mockedUseKeypress = vi.mocked(useKeypress);
const mockedUseConfig = vi.mocked(useConfig);
const mockedUseSettings = vi.mocked(useSettings);
const mockedLoadSettings = vi.mocked(loadSettings);
let keypressHandler: ((key: Key) => void) | null = null;

/**
 * Returns a `useConfig` return value with `disableAllHooks` flipped on, while
 * keeping every other method shaped like the default mock at the top of this
 * file. Used with `mockReturnValueOnce` for the initial render — the dialog's
 * navigation stack is seeded in a `useState` initializer that only consults
 * `disableAllHooks` once, so subsequent renders falling back to the default
 * mock is fine.
 *
 * 日本語
 * `disableAllHooks` だけを有効にし、他のメソッドはこのファイル上部の既定モックと同じ形にした
 * `useConfig` の戻り値を返す。初回描画用に `mockReturnValueOnce` と組み合わせて使う —
 * ダイアログのナビゲーションスタックは `useState` の初期化関数で作られ、そこで
 * `disableAllHooks` を参照するのは 1 回だけなので、2 回目以降の描画が既定モックに
 * 戻っても問題ない。
 */
function disabledHooksConfig(): ReturnType<typeof useConfig> {
  return {
    getExtensions: vi.fn(() => []),
    getDisableAllHooks: vi.fn(() => true),
    getHookSystem: vi.fn(() => ({
      getSessionHooksManager: vi.fn(() => ({
        getAllSessionHooks: vi.fn(() => []),
      })),
    })),
    getSessionId: vi.fn(() => 'test-session-id'),
    isProjectHooksPendingApproval: vi.fn(() => false),
    isProjectHooksRejected: vi.fn(() => false),
  } as unknown as ReturnType<typeof useConfig>;
}

// 【補足】i18n のモック。件数を埋め込む文言（一覧画面・無効化画面で使うもの）だけ補間し、
// それ以外はキーをそのまま返す。
vi.mock('../../../i18n/index.js', () => ({
  t: vi.fn((key: string, options?: { count?: string }) => {
    if (key === '{{count}} hook configured' && options?.count) {
      return `${options.count} hook configured`;
    }
    if (key === '{{count}} hooks configured' && options?.count) {
      return `${options.count} hooks configured`;
    }
    if (key === '{{count}} configured hook' && options?.count) {
      return `${options.count} configured hook`;
    }
    if (key === '{{count}} configured hooks' && options?.count) {
      return `${options.count} configured hooks`;
    }
    if (
      key ===
        'All hooks are currently disabled. You have {{count}} that are not running.' &&
      options?.count
    ) {
      return `All hooks are currently disabled. You have ${options.count} that are not running.`;
    }
    return key;
  }),
}));

vi.mock('../../hooks/useTerminalSize.js', () => ({
  useTerminalSize: vi.fn(() => ({ columns: 120, rows: 24 })),
}));

// 【補足】useConfig の既定モック。フック有効・拡張なし・セッションフックなし・
// プロジェクトフックは承認済み（保留でも拒否でもない）という標準状態を返す。
vi.mock('../../contexts/ConfigContext.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../contexts/ConfigContext.js')>();
  return {
    ...actual,
    useConfig: vi.fn(() => ({
      getExtensions: vi.fn(() => []),
      getDisableAllHooks: vi.fn(() => false),
      getHookSystem: vi.fn(() => ({
        getSessionHooksManager: vi.fn(() => ({
          getAllSessionHooks: vi.fn(() => []),
        })),
      })),
      getSessionId: vi.fn(() => 'test-session-id'),
      isProjectHooksPendingApproval: vi.fn(() => false),
      isProjectHooksRejected: vi.fn(() => false),
    })),
  };
});

// 【補足】loadSettings（設定ファイルをディスクから読む関数）をモック化し、
// 「呼ばれていないこと」を検証できるようにする。useSettings（セッション中の設定）は
// 各テストで mockSettingsHooks() により中身を与える。
vi.mock('../../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../config/settings.js')>();
  return {
    ...actual,
    loadSettings: vi.fn(() => ({
      forScope: vi.fn(() => ({ settings: {} })),
    })),
  };
});

vi.mock('../../contexts/SettingsContext.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../contexts/SettingsContext.js')>();
  return { ...actual, useSettings: vi.fn() };
});

vi.mock('../../semantic-colors.js', () => ({
  theme: {
    text: {
      primary: 'white',
      secondary: 'gray',
      accent: 'cyan',
    },
    status: {
      success: 'green',
      error: 'red',
      warning: 'yellow',
    },
    border: {
      default: 'gray',
    },
  },
}));

// 【補足】core のデバッグロガーだけを何もしないモックに差し替え、テスト出力を汚さないようにする。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: vi.fn(() => ({
      log: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    })),
  };
});

function createKey(name: string, sequence = ''): Key {
  return {
    name,
    sequence,
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
  };
}

// 【補足】useSettings が返す設定のうち hooks 部分を、ユーザースコープとワークスペース
// （プロジェクト）スコープで別々に与えるヘルパー。それ以外のスコープは空。
// hooks の形は settings.json と同じ「イベント名 → [{ matcher, hooks: [...] }]」。
function mockSettingsHooks(
  userHooks: Record<string, unknown>,
  workspaceHooks: Record<string, unknown> = {},
): void {
  mockedUseSettings.mockReturnValue({
    forScope: vi.fn((scope: SettingScope) => ({
      settings:
        scope === SettingScope.User
          ? { hooks: userHooks }
          : scope === SettingScope.Workspace
            ? { hooks: workspaceHooks }
            : { hooks: {} },
    })),
  } as unknown as ReturnType<typeof useSettings>);
}

// 【補足】最後に登録されたキーハンドラーへキー入力を送る。画面が変わるとハンドラーも
// 新しい state を閉じ込めたものに再登録されるので、常に最新（at(-1)）を使う。
function pressKey(name: string, sequence = ''): void {
  const latestHandler = mockedUseKeypress.mock.calls.at(-1)?.[0];
  expect(latestHandler).toBeDefined();
  latestHandler!(createKey(name, sequence));
}

describe('HooksManagementDialog', () => {
  const mockOnClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockSettingsHooks({});
    keypressHandler = null;

    mockedUseKeypress.mockImplementation((handler) => {
      keypressHandler = handler;
    });
  });

  afterEach(() => {
    keypressHandler = null;
    cleanup();
  });

  it('should render loading state initially', () => {
    const { lastFrame } = renderWithProviders(
      <HooksManagementDialog onClose={mockOnClose} />,
    );

    expect(lastFrame()).toContain('Loading hooks');
  });

  // 【補足】フック定義は useSettings（起動中のセッションが持つ設定）から取得し、
  // loadSettings で設定ファイルを読み直さないこと。読み直すと、セッションで実際に
  // 使われている内容と画面表示が食い違う恐れがある。
  it('uses live session settings without reading settings files again', async () => {
    mockSettingsHooks({
      PreToolUse: [
        {
          matcher: 'Read',
          hooks: [{ type: 'command', command: 'echo session-settings' }],
        },
      ],
    });
    const { lastFrame } = renderWithProviders(
      <HooksManagementDialog onClose={mockOnClose} />,
    );

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('1 hook configured');
    });
    expect(mockedLoadSettings).not.toHaveBeenCalled();
    expect(mockedUseSettings).toHaveBeenCalled();
  });

  it('should allow Escape to close during loading state', () => {
    renderWithProviders(<HooksManagementDialog onClose={mockOnClose} />);

    expect(keypressHandler).not.toBeNull();
    keypressHandler!(createKey('escape', '\x1b'));

    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】セッションにフックシステムが無い（getHookSystem が undefined）場合は、
  // 「メニューを開き直すと再読み込み」の案内を出さないこと。
  // withImplementation は、渡した非同期関数の実行中だけ一時的に実装を差し替える vitest の機能。
  it('does not advertise reload when the session has no hook system', async () => {
    const config = mockedUseConfig()!;
    vi.mocked(config.getHookSystem).mockReturnValue(undefined);
    await mockedUseConfig.withImplementation(
      () => config,
      async () => {
        const { lastFrame } = renderWithProviders(
          <HooksManagementDialog onClose={mockOnClose} />,
        );

        await vi.waitFor(() => {
          expect(lastFrame()).toContain('This menu is read-only.');
        });
        expect(lastFrame()).not.toContain('Reopen this menu');
      },
    );
  });

  it('should register the keypress handler with isActive: true', () => {
    renderWithProviders(<HooksManagementDialog onClose={mockOnClose} />);

    expect(mockedUseKeypress).toHaveBeenCalled();
    expect(mockedUseKeypress.mock.calls[0][1]).toEqual({ isActive: true });
  });

  it('should render HOOKS_DISABLED step on first render when disableAllHooks is true', () => {
    // `renderContent` checks the HOOKS_DISABLED branch before the isLoading
    // branch, so the disabled view is visible synchronously on the initial
    // render — no need to wait for the hooks-loading effect.
    // （訳）`renderContent` は isLoading の分岐より先に HOOKS_DISABLED の分岐を判定するので、
    // 無効化画面は初回描画の時点で同期的に表示される。フック読み込みの Effect を待つ必要はない。
    mockedUseConfig.mockReturnValueOnce(disabledHooksConfig());

    const { lastFrame } = renderWithProviders(
      <HooksManagementDialog onClose={mockOnClose} />,
    );

    expect(lastFrame()).toContain('Hook Configuration - Disabled');
  });

  it('should close dialog on Escape when disableAllHooks is true', () => {
    mockedUseConfig.mockReturnValueOnce(disabledHooksConfig());

    renderWithProviders(<HooksManagementDialog onClose={mockOnClose} />);

    expect(keypressHandler).not.toBeNull();
    keypressHandler!(createKey('escape', '\x1b'));

    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】画面遷移: イベント一覧で Enter → PreToolUse のマッチャー一覧 → ↓ で Bash →
  // Enter でマッチャー詳細（コマンド echo bash を表示）→ Esc でマッチャー一覧へ戻る。
  it('should navigate from a matcher hook to matcher detail', async () => {
    mockSettingsHooks({
      PreToolUse: [
        {
          matcher: 'Read',
          hooks: [{ type: 'command', command: 'echo read' }],
        },
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'echo bash' }],
        },
      ],
    });

    const { lastFrame } = renderWithProviders(
      <HooksManagementDialog onClose={mockOnClose} />,
    );

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('Hooks');
    });

    pressKey('return');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('[User] Read');
    });

    pressKey('down');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('❯ 2. [User] Bash');
    });
    pressKey('return');

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('PreToolUse - Matcher: Bash');
      expect(lastFrame()).toContain('echo bash');
    });

    pressKey('escape', '\x1b');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('PreToolUse - Matchers');
    });
  });

  // 【補足】args 配列付きのコマンド（exec 形式: command='node', args=['check.js']）は
  // 未対応なので実行されない。一覧では「skipped (unsupported args)」と明示し、
  // 空の args を持つ通常のフックは普通に表示されること。件数には両方が数えられる。
  it('marks an exec-form command hook as skipped alongside a runnable hook', async () => {
    mockSettingsHooks({
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: 'node', args: ['check.js'] },
            { type: 'command', command: 'echo valid', args: [] },
          ],
        },
      ],
    });

    const { lastFrame } = renderWithProviders(
      <HooksManagementDialog onClose={mockOnClose} />,
    );

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('2 hooks configured');
    });
    pressKey('return');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('[User] Bash');
    });
    pressKey('return');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain(
        '[command] skipped (unsupported args) · node',
      );
      expect(lastFrame()).toContain('[command] echo valid');
    });
  });

  // 【補足】画面遷移: マッチャー詳細でさらに ↓ + Enter すると、2 番目のフック
  // （echo second）の詳細画面「Hook details」まで進めること。
  it('should navigate from matcher detail to config detail', async () => {
    mockSettingsHooks({
      PreToolUse: [
        {
          matcher: 'Read',
          hooks: [{ type: 'command', command: 'echo read' }],
        },
        {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: 'echo first' },
            { type: 'command', command: 'echo second' },
          ],
        },
      ],
    });

    const { lastFrame } = renderWithProviders(
      <HooksManagementDialog onClose={mockOnClose} />,
    );

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('Hooks');
    });

    pressKey('return');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('[User] Read');
    });
    pressKey('down');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('❯ 2. [User] Bash');
    });
    pressKey('return');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('PreToolUse - Matcher: Bash');
    });

    pressKey('down');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('❯ 2. [command] echo second');
    });
    pressKey('return');

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('Hook details');
      expect(lastFrame()).toContain('echo second');
    });
  });

  // 【補足】マッチャー非対応の Stop イベントでは、マッチャー一覧を挟まずフック一覧へ直接進むこと。
  // 1. DISPLAY_HOOK_EVENTS（表示順のイベント一覧）上の Stop の位置まで ↓ を押す
  //    （1 回ごとにカーソル移動を待つ。番号は 2 桁にそろえるため ' 2.' のように空白が入る）
  // 2. Enter で Stop のフック一覧 → ↓ + Enter で 2 番目のフックの詳細へ
  it('should navigate directly from a non-matcher hook to config detail', async () => {
    mockSettingsHooks({
      Stop: [
        {
          hooks: [{ type: 'command', command: 'echo stop one' }],
        },
        {
          hooks: [{ type: 'command', command: 'echo stop two' }],
        },
      ],
    });

    const { lastFrame } = renderWithProviders(
      <HooksManagementDialog onClose={mockOnClose} />,
    );

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('Hooks');
    });

    const stopEventIndex = DISPLAY_HOOK_EVENTS.indexOf(HookEventName.Stop);
    for (let i = 0; i < stopEventIndex; i++) {
      pressKey('down');
      await vi.waitFor(() => {
        expect(lastFrame()).toContain(`❯  ${i + 2}.`);
      });
    }
    await vi.waitFor(() => {
      expect(lastFrame()).toContain(`❯  ${stopEventIndex + 1}. Stop`);
    });
    pressKey('return');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('Stop');
      expect(lastFrame()).toContain('echo stop one');
    });

    pressKey('down');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('❯ 2. [command] echo stop two');
    });
    pressKey('return');

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('Hook details');
      expect(lastFrame()).toContain('echo stop two');
    });
  });

  // 【補足】プロジェクト（ワークスペース）設定のフックは、利用者の承認待ち
  // （isProjectHooksPendingApproval）の間は実行されない。その場合、フック一覧で
  // 「Local Settings · disabled」と表示し、さらに理由として未承認（…approved)）か
  // 拒否済み（…rejected)）かを示すこと。it.each で 2 パターンを検証する。
  // onTestFinished でテスト終了時に useConfig の既定実装へ戻し、他テストへの影響を防ぐ。
  it.each([
    [false, 'approved)'],
    [true, 'rejected)'],
  ])(
    'marks withheld project hooks (rejected: %s) as %s',
    async (rejected, label) => {
      const defaultConfig = mockedUseConfig.getMockImplementation();
      onTestFinished(() => {
        mockedUseConfig.mockImplementation(defaultConfig!);
      });
      mockedUseConfig.mockImplementation(
        () =>
          ({
            ...disabledHooksConfig(),
            getDisableAllHooks: vi.fn(() => false),
            isProjectHooksPendingApproval: vi.fn(() => true),
            isProjectHooksRejected: vi.fn(() => rejected),
          }) as unknown as ReturnType<typeof useConfig>,
      );
      mockSettingsHooks(
        {},
        {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: './repo-hook.sh' }],
            },
          ],
        },
      );

      const { lastFrame } = renderWithProviders(
        <HooksManagementDialog onClose={mockOnClose} />,
      );
      await vi.waitFor(() => {
        expect(lastFrame()).toContain('Hooks');
      });
      pressKey('return');
      await vi.waitFor(() => {
        expect(lastFrame()).toContain('Bash');
      });
      pressKey('return');

      await vi.waitFor(() => {
        expect(lastFrame()).toContain('./repo-hook.sh');
        expect(lastFrame()).toContain('Local Settings · disabled');
        expect(lastFrame()).toContain(label);
      });
    },
  );

  // 【補足】承認ゲートの対象外のセッションでも、フォルダーが信頼されていない
  // （getProjectHooks が undefined = プロジェクトフックが読み込まれていない）場合は
  // 「Local Settings · disabled」と表示すること。ただし承認の問題ではないので
  // 「not approved」は表示しない。
  it('marks project hooks disabled when an ungated session lacks folder trust', async () => {
    const defaultConfig = mockedUseConfig.getMockImplementation();
    onTestFinished(() => {
      mockedUseConfig.mockImplementation(defaultConfig!);
    });
    mockedUseConfig.mockImplementation(
      () =>
        ({
          ...disabledHooksConfig(),
          getDisableAllHooks: vi.fn(() => false),
          isProjectHooksPendingApproval: vi.fn(() => false),
          isProjectHooksRejected: vi.fn(() => false),
          getProjectHooks: vi.fn(() => undefined),
        }) as unknown as ReturnType<typeof useConfig>,
    );
    mockSettingsHooks(
      {},
      {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: './repo-hook.sh' }],
          },
        ],
      },
    );

    const { lastFrame } = renderWithProviders(
      <HooksManagementDialog onClose={mockOnClose} />,
    );
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('Hooks');
    });
    pressKey('return');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('Bash');
    });
    pressKey('return');

    await vi.waitFor(() => {
      expect(lastFrame()).toContain('./repo-hook.sh');
      expect(lastFrame()).toContain('Local Settings · disabled');
      expect(lastFrame()).not.toContain('not approved');
    });
  });
});
