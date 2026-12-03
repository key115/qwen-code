/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  type MockedFunction,
  type Mock,
} from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  emitAutoModeEntryNotices,
  useAutoAcceptIndicator,
} from './useAutoAcceptIndicator.js';

import { Config, ApprovalMode } from '@qwen-code/qwen-code-core';
import type { Config as ActualConfigType } from '@qwen-code/qwen-code-core';
import type { Key } from './useKeypress.js';
import { useKeypress } from './useKeypress.js';
import { MessageType } from '../types.js';
import { setLanguage, setLanguageAsync } from '../../i18n/index.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: useAutoAcceptIndicator / emitAutoModeEntryNotices（useAutoAcceptIndicator.ts）の単体テスト。
// このフックは AppContainer.tsx から呼ばれ、現在の承認モード（ApprovalMode: ツール実行時にユーザー確認を
// 求めるかの権限設定）を画面表示用に保持し、Shift+Tab（Windows では Tab も）でモードを順に切り替える。
// 切り替え順: DEFAULT → AUTO_EDIT → AUTO → YOLO → PLAN → DEFAULT。
// emitAutoModeEntryNotices は AUTO モード（LLM 分類器がツール呼び出しの安全性を判定して自動承認する）
// に入ったときの案内文を出し、一度表示したら設定 ui.autoModeAcknowledged に記録して以後は出さない。
// 検証項目: 初期値、キー操作による循環、無関係なキーで切り替わらないこと、未信頼フォルダでの拒否表示、
// コールバック通知、案内文の多言語対応、Windows 固有の Tab 挙動。

// 【補足】useKeypress を自動モック化する。キー入力ハンドラーを登録するだけのモック実装に差し替え、
// 登録されたハンドラーを capturedUseKeypressHandler に保存して、テストから直接キー入力を流し込む。
vi.mock('./useKeypress.js');

// 【補足】コアの Config クラスだけをモック（vi.fn）に差し替え、他のエクスポート（ApprovalMode など）は本物を使う。
// 本物の Config は初期化が重い（ファイル・ツール登録など）ため、テストでは使えない。
vi.mock('@qwen-code/qwen-code-core', async () => {
  const actualServerModule = (await vi.importActual(
    '@qwen-code/qwen-code-core',
  )) as Record<string, unknown>;
  return {
    ...actualServerModule,
    Config: vi.fn(),
  };
});

// 【補足】モック Config インスタンスの型。フックが実際に使うのは getApprovalMode / setApprovalMode /
// isTrustedFolder 程度だが、元のテストは Config の多くのメソッドをまとめて定義している。
interface MockConfigInstanceShape {
  getApprovalMode: Mock<() => ApprovalMode>;
  setApprovalMode: Mock<(value: ApprovalMode) => void>;
  isTrustedFolder: Mock<() => boolean>;
  getCoreTools: Mock<() => string[]>;
  getToolDiscoveryCommand: Mock<() => string | undefined>;
  getTargetDir: Mock<() => string>;
  getApiKey: Mock<() => string>;
  getModel: Mock<() => string>;
  getSandbox: Mock<() => boolean | string>;
  getDebugMode: Mock<() => boolean>;
  getQuestion: Mock<() => string | undefined>;
  getFullContext: Mock<() => boolean>;
  getUserAgent: Mock<() => string>;
  getUserMemory: Mock<() => string>;
  getMemoryFileCount: Mock<() => number>;
  getToolRegistry: Mock<() => { discoverTools: Mock<() => void> }>;
}

type UseKeypressHandler = (key: Key) => void;

// 【補足】AUTO モード案内を確認済みかどうか（ui.autoModeAcknowledged）だけを持つ設定モックを作る。
function createMockSettings(autoModeAcknowledged: boolean): LoadedSettings {
  return {
    merged: { ui: { autoModeAcknowledged } },
    setValue: vi.fn(),
  } as unknown as LoadedSettings;
}

describe('useAutoAcceptIndicator', () => {
  let mockConfigInstance: MockConfigInstanceShape;
  let capturedUseKeypressHandler: UseKeypressHandler;
  let mockedUseKeypress: MockedFunction<typeof useKeypress>;

  // 【補足】各テスト前の準備:
  // 1. `new Config()` が呼ばれたらモックインスタンスを返すようにする
  // 2. setApprovalMode が呼ばれたら getApprovalMode がその値を返すように連動させる（本物の状態変化を再現）
  // 3. useKeypress のモックが受け取ったハンドラーを保存する
  beforeEach(() => {
    vi.resetAllMocks();

    (
      Config as unknown as MockedFunction<() => MockConfigInstanceShape>
    ).mockImplementation(() => {
      const instanceGetApprovalModeMock = vi.fn();
      const instanceSetApprovalModeMock = vi.fn();

      const instance: MockConfigInstanceShape = {
        getApprovalMode: instanceGetApprovalModeMock as Mock<
          () => ApprovalMode
        >,
        setApprovalMode: instanceSetApprovalModeMock as Mock<
          (value: ApprovalMode) => void
        >,
        isTrustedFolder: vi.fn().mockReturnValue(true) as Mock<() => boolean>,
        getCoreTools: vi.fn().mockReturnValue([]) as Mock<() => string[]>,
        getToolDiscoveryCommand: vi.fn().mockReturnValue(undefined) as Mock<
          () => string | undefined
        >,
        getTargetDir: vi.fn().mockReturnValue('.') as Mock<() => string>,
        getApiKey: vi.fn().mockReturnValue('test-api-key') as Mock<
          () => string
        >,
        getModel: vi.fn().mockReturnValue('test-model') as Mock<() => string>,
        getSandbox: vi.fn().mockReturnValue(false) as Mock<
          () => boolean | string
        >,
        getDebugMode: vi.fn().mockReturnValue(false) as Mock<() => boolean>,
        getQuestion: vi.fn().mockReturnValue(undefined) as Mock<
          () => string | undefined
        >,
        getFullContext: vi.fn().mockReturnValue(false) as Mock<() => boolean>,
        getUserAgent: vi.fn().mockReturnValue('test-user-agent') as Mock<
          () => string
        >,
        getUserMemory: vi.fn().mockReturnValue('') as Mock<() => string>,
        getMemoryFileCount: vi.fn().mockReturnValue(0) as Mock<() => number>,
        getToolRegistry: vi
          .fn()
          .mockReturnValue({ discoverTools: vi.fn() }) as Mock<
          () => { discoverTools: Mock<() => void> }
        >,
      };
      instanceSetApprovalModeMock.mockImplementation((value: ApprovalMode) => {
        instanceGetApprovalModeMock.mockReturnValue(value);
      });
      return instance;
    });

    mockedUseKeypress = useKeypress as MockedFunction<typeof useKeypress>;
    mockedUseKeypress.mockImplementation(
      (handler: UseKeypressHandler, _options) => {
        capturedUseKeypressHandler = handler;
      },
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockConfigInstance = new (Config as any)() as MockConfigInstanceShape;
  });

  // 【補足】以下 4 件: 初期表示が Config の現在の承認モードと一致し、初回レンダーで 1 回だけ読むことを確認。
  it('should initialize with ApprovalMode.AUTO_EDIT if config.getApprovalMode returns ApprovalMode.AUTO_EDIT', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.AUTO_EDIT);
    const { result } = renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: vi.fn(),
      }),
    );
    expect(result.current).toBe(ApprovalMode.AUTO_EDIT);
    expect(mockConfigInstance.getApprovalMode).toHaveBeenCalledTimes(1);
  });

  it('should initialize with ApprovalMode.DEFAULT if config.getApprovalMode returns ApprovalMode.DEFAULT', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
    const { result } = renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: vi.fn(),
      }),
    );
    expect(result.current).toBe(ApprovalMode.DEFAULT);
    expect(mockConfigInstance.getApprovalMode).toHaveBeenCalledTimes(1);
  });

  it('should initialize with ApprovalMode.YOLO if config.getApprovalMode returns ApprovalMode.YOLO', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.YOLO);
    const { result } = renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: vi.fn(),
      }),
    );
    expect(result.current).toBe(ApprovalMode.YOLO);
    expect(mockConfigInstance.getApprovalMode).toHaveBeenCalledTimes(1);
  });

  it('should initialize with ApprovalMode.PLAN if config.getApprovalMode returns ApprovalMode.PLAN', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.PLAN);
    const { result } = renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: vi.fn(),
      }),
    );
    expect(result.current).toBe(ApprovalMode.PLAN);
    expect(mockConfigInstance.getApprovalMode).toHaveBeenCalledTimes(1);
  });

  // 【補足】Shift+Tab を押すたびに DEFAULT → AUTO_EDIT → AUTO → YOLO → PLAN → DEFAULT と一周することを確認。
  // 各ステップで Config への反映（setApprovalMode）と表示値（result.current）の両方を検証する。
  it('should cycle approval modes when Shift+Tab is pressed', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
    const { result } = renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: vi.fn(),
      }),
    );
    expect(result.current).toBe(ApprovalMode.DEFAULT);

    act(() => {
      capturedUseKeypressHandler({
        name: 'tab',
        shift: true,
      } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.AUTO_EDIT,
    );
    expect(result.current).toBe(ApprovalMode.AUTO_EDIT);

    act(() => {
      capturedUseKeypressHandler({
        name: 'tab',
        shift: true,
      } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.AUTO,
    );
    expect(result.current).toBe(ApprovalMode.AUTO);

    act(() => {
      capturedUseKeypressHandler({
        name: 'tab',
        shift: true,
      } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.YOLO,
    );
    expect(result.current).toBe(ApprovalMode.YOLO);

    act(() => {
      capturedUseKeypressHandler({
        name: 'tab',
        shift: true,
      } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.PLAN,
    );
    expect(result.current).toBe(ApprovalMode.PLAN);

    act(() => {
      capturedUseKeypressHandler({
        name: 'tab',
        shift: true,
      } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.DEFAULT,
    );
    expect(result.current).toBe(ApprovalMode.DEFAULT);
  });

  it('should not cycle approval modes when Ctrl+Shift+Tab is pressed', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
    const { result } = renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: vi.fn(),
      }),
    );

    // Ctrl+Shift+Tab is a completion-category navigation binding (#8069); it
    // must not also cycle the approval mode in Kitty-protocol terminals that
    // report the ctrl modifier on Shift+Tab.
    //
    // 日本語
    // Ctrl+Shift+Tab は補完候補のカテゴリ移動に割り当てられたキー（#8069）。Shift+Tab に ctrl 修飾を
    // 付けて報告する Kitty プロトコル対応端末で、これが承認モードの循環も同時に起こしてはならない。
    act(() => {
      capturedUseKeypressHandler({
        name: 'tab',
        shift: true,
        ctrl: true,
      } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).not.toHaveBeenCalled();
    expect(result.current).toBe(ApprovalMode.DEFAULT);
  });

  // 【補足】Shift なしの Tab や無関係なキーの組み合わせでは切り替わらないことを確認する。
  // ただし Windows では Tab 単独でも切り替わる仕様なので、プラットフォームで期待値を分けている。
  it('should not toggle if only one key or other keys combinations are pressed', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
    renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: vi.fn(),
      }),
    );

    act(() => {
      capturedUseKeypressHandler({
        name: 'tab',
        shift: false,
      } as Key);
    });
    if (process.platform === 'win32') {
      // On Windows, Tab alone toggles approval mode
      // Windows では Tab 単独でも承認モードが切り替わる
      expect(mockConfigInstance.setApprovalMode).toHaveBeenCalled();
      mockConfigInstance.setApprovalMode.mockClear();
    } else {
      expect(mockConfigInstance.setApprovalMode).not.toHaveBeenCalled();
    }

    act(() => {
      capturedUseKeypressHandler({
        name: 'unknown',
        shift: true,
      } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).not.toHaveBeenCalled();

    act(() => {
      capturedUseKeypressHandler({
        name: 'a',
        shift: false,
        ctrl: false,
      } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).not.toHaveBeenCalled();

    act(() => {
      capturedUseKeypressHandler({ name: 'y', ctrl: false } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).not.toHaveBeenCalled();

    act(() => {
      capturedUseKeypressHandler({ name: 'a', ctrl: true } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).not.toHaveBeenCalled();

    act(() => {
      capturedUseKeypressHandler({ name: 'y', shift: true } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).not.toHaveBeenCalled();

    act(() => {
      capturedUseKeypressHandler({
        name: 'a',
        ctrl: true,
        shift: true,
      } as Key);
    });
    expect(mockConfigInstance.setApprovalMode).not.toHaveBeenCalled();
  });

  // 【補足】/approval-mode コマンドなど、キー操作以外で Config の承認モードが変わった場合でも、
  // 再レンダー時に読み直して表示を更新することを確認する。フックはレンダーのたびに getApprovalMode を
  // 呼ぶので、回数 3 は「初回レンダー」「rerender」「useEffect の setState による再レンダー」の合計。
  it('should update indicator when config value changes externally (useEffect dependency)', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
    const { result, rerender } = renderHook(
      (props: { config: ActualConfigType; addItem: () => void }) =>
        useAutoAcceptIndicator(props),
      {
        initialProps: {
          config: mockConfigInstance as unknown as ActualConfigType,
          addItem: vi.fn(),
        },
      },
    );
    expect(result.current).toBe(ApprovalMode.DEFAULT);

    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.AUTO_EDIT);

    rerender({
      config: mockConfigInstance as unknown as ActualConfigType,
      addItem: vi.fn(),
    });
    expect(result.current).toBe(ApprovalMode.AUTO_EDIT);
    expect(mockConfigInstance.getApprovalMode).toHaveBeenCalledTimes(3);
  });

  // 【補足】未信頼フォルダでは Config.setApprovalMode が特権モードへの変更を例外で拒否する。
  // フックはその例外を捕捉し、エラー文を INFO として履歴に表示する（クラッシュさせない）ことを確認する。
  // PLAN は特権モードではないので YOLO → PLAN は拒否されず、メッセージも出ない。
  describe('in untrusted folders', () => {
    beforeEach(() => {
      mockConfigInstance.isTrustedFolder.mockReturnValue(false);
    });

    it('should show a warning when cycling from DEFAULT to AUTO_EDIT', () => {
      const errorMessage =
        'Cannot enable privileged approval modes in an untrusted folder.';
      mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
      mockConfigInstance.setApprovalMode.mockImplementation(() => {
        throw new Error(errorMessage);
      });

      const mockAddItem = vi.fn();
      renderHook(() =>
        useAutoAcceptIndicator({
          config: mockConfigInstance as unknown as ActualConfigType,
          addItem: mockAddItem,
        }),
      );

      act(() => {
        capturedUseKeypressHandler({ name: 'tab', shift: true } as Key);
      });

      expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.AUTO_EDIT,
      );
      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: errorMessage,
        },
        expect.any(Number),
      );
    });

    it('should show a warning when cycling from AUTO_EDIT to AUTO', () => {
      const errorMessage =
        'Cannot enable privileged approval modes in an untrusted folder.';
      mockConfigInstance.getApprovalMode.mockReturnValue(
        ApprovalMode.AUTO_EDIT,
      );
      mockConfigInstance.setApprovalMode.mockImplementation(() => {
        throw new Error(errorMessage);
      });

      const mockAddItem = vi.fn();
      renderHook(() =>
        useAutoAcceptIndicator({
          config: mockConfigInstance as unknown as ActualConfigType,
          addItem: mockAddItem,
        }),
      );

      act(() => {
        capturedUseKeypressHandler({ name: 'tab', shift: true } as Key);
      });

      expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.AUTO,
      );
      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: errorMessage,
        },
        expect.any(Number),
      );
    });

    it('should cycle from YOLO to PLAN when Shift+Tab is pressed', () => {
      mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.YOLO);
      const mockAddItem = vi.fn();
      renderHook(() =>
        useAutoAcceptIndicator({
          config: mockConfigInstance as unknown as ActualConfigType,
          addItem: mockAddItem,
        }),
      );

      act(() => {
        capturedUseKeypressHandler({ name: 'tab', shift: true } as Key);
      });

      expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(mockConfigInstance.getApprovalMode()).toBe(ApprovalMode.PLAN);
      expect(mockAddItem).not.toHaveBeenCalled();
    });
  });

  // 【補足】以下 3 件: モード変更時に任意のコールバック onApprovalModeChange で新しいモードを
  // 呼び出し元へ通知すること、未指定でも問題ないこと、複数回の変更で順に通知されることを確認する。
  it('should call onApprovalModeChange when switching to AUTO_EDIT mode', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);

    const mockOnApprovalModeChange = vi.fn();

    renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        onApprovalModeChange: mockOnApprovalModeChange,
      }),
    );

    act(() => {
      capturedUseKeypressHandler({ name: 'tab', shift: true } as Key);
    });

    expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.AUTO_EDIT,
    );
    expect(mockOnApprovalModeChange).toHaveBeenCalledWith(
      ApprovalMode.AUTO_EDIT,
    );
  });

  it('should not call onApprovalModeChange when callback is not provided', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);

    renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
      }),
    );

    act(() => {
      capturedUseKeypressHandler({ name: 'tab', shift: true } as Key);
    });

    expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.AUTO_EDIT,
    );
    // Should not throw an error when callback is not provided
    // コールバックが渡されていなくてもエラーを投げないこと
  });

  it('should handle multiple mode changes correctly', () => {
    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);

    const mockOnApprovalModeChange = vi.fn();

    renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        onApprovalModeChange: mockOnApprovalModeChange,
      }),
    );

    // Switch to AUTO_EDIT
    // AUTO_EDIT に切り替え
    act(() => {
      capturedUseKeypressHandler({ name: 'tab', shift: true } as Key);
    });

    // Switch to AUTO
    // AUTO に切り替え
    act(() => {
      capturedUseKeypressHandler({ name: 'tab', shift: true } as Key);
    });

    expect(mockOnApprovalModeChange).toHaveBeenCalledTimes(2);
    expect(mockOnApprovalModeChange).toHaveBeenNthCalledWith(
      1,
      ApprovalMode.AUTO_EDIT,
    );
    expect(mockOnApprovalModeChange).toHaveBeenNthCalledWith(
      2,
      ApprovalMode.AUTO,
    );
  });

  // 【補足】AUTO モード案内文が i18n（多言語化）経由で英語のまま正しく出ることを確認する。
  it('should emit the localizable AUTO mode entry notice', async () => {
    await setLanguageAsync('en');
    const mockAddItem = vi.fn();

    emitAutoModeEntryNotices({
      config: mockConfigInstance as unknown as ActualConfigType,
      addItem: mockAddItem,
    });

    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text:
          'Auto mode enabled.\n' +
          '   An LLM classifier evaluates each tool call — safe actions auto-approve,\n' +
          '   risky ones are blocked. Exit: Shift+Tab or /approval-mode default.',
      },
      expect.any(Number),
    );
  });

  // 【補足】翻訳キーが読み込まれていない言語（ここでは 'ca'）では、t() がキー文字列をそのまま返して
  // しまうため、既定の英文にフォールバックすることを確認する。言語切り替え時の警告出力（stderr）は
  // テストの出力を汚さないようにスパイで握りつぶし、最後に元へ戻す。
  it('should fall back to readable English when the entry notice key is not loaded', async () => {
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    setLanguage('ca');
    try {
      const mockAddItem = vi.fn();

      emitAutoModeEntryNotices({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: mockAddItem,
      });

      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text:
            'Auto mode enabled.\n' +
            '   An LLM classifier evaluates each tool call — safe actions auto-approve,\n' +
            '   risky ones are blocked. Exit: Shift+Tab or /approval-mode default.',
        },
        expect.any(Number),
      );
    } finally {
      stderrWrite.mockRestore();
      await setLanguageAsync('en');
    }
  });

  // 【補足】案内を表示したら ui.autoModeAcknowledged=true を User スコープに保存し、次回以降は出さない。
  it('should persist acknowledgement after emitting the AUTO mode entry notice', async () => {
    await setLanguageAsync('en');
    const mockAddItem = vi.fn();
    const mockSettings = createMockSettings(false);

    emitAutoModeEntryNotices({
      config: mockConfigInstance as unknown as ActualConfigType,
      settings: mockSettings,
      addItem: mockAddItem,
    });

    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.INFO,
        text: expect.stringContaining('Auto mode enabled.'),
      }),
      expect.any(Number),
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'ui.autoModeAcknowledged',
      true,
    );
  });

  // 【補足】確認済み（true）なら案内を出さず、設定の再保存もしない。
  it('should skip the AUTO mode entry notice after acknowledgement', async () => {
    await setLanguageAsync('en');
    const mockAddItem = vi.fn();
    const mockSettings = createMockSettings(true);

    emitAutoModeEntryNotices({
      config: mockConfigInstance as unknown as ActualConfigType,
      settings: mockSettings,
      addItem: mockAddItem,
    });

    expect(mockAddItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Auto mode enabled.'),
      }),
      expect.any(Number),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalled();
  });

  // 【補足】現在の言語（ここでは中国語 zh）の翻訳で案内文が出ることを確認する。最後に英語へ戻して
  // 他のテストへ影響を残さない。
  it('should emit the AUTO mode entry notice with the active locale', async () => {
    await setLanguageAsync('zh');
    try {
      const mockAddItem = vi.fn();

      emitAutoModeEntryNotices({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: mockAddItem,
      });

      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text:
            '已启用自动模式。\n' +
            '   LLM 分类器会评估每次工具调用 — 安全操作将自动批准，\n' +
            '   有风险的操作将被阻止。退出：Shift+Tab 或 /approval-mode default。',
        },
        expect.any(Number),
      );
    } finally {
      await setLanguageAsync('en');
    }
  });

  // 【補足】Windows（process.platform を書き換えて模擬）では Tab 単独でもモードが切り替わるが、
  // 補完候補の表示中など Tab を別用途に使うべき場面では shouldBlockTab が true を返し、切り替えを止める。
  // process.platform は通常読み取り専用なので Object.defineProperty で上書きし、最後に元へ戻す。
  it('should not cycle approval mode on Windows when shouldBlockTab returns true', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', {
      value: 'win32',
    });

    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
    const mockShouldBlockTab = vi.fn(() => true);

    renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: vi.fn(),
        shouldBlockTab: mockShouldBlockTab,
      }),
    );

    // Simulate Tab key press on Windows
    // Windows での Tab キー押下を模擬する
    act(() => {
      capturedUseKeypressHandler({
        name: 'tab',
        shift: false,
        ctrl: false,
        meta: false,
      } as Key);
    });

    // Should call shouldBlockTab to check if autocomplete is active
    // 補完が有効かどうか確認するため shouldBlockTab が呼ばれるはず
    expect(mockShouldBlockTab).toHaveBeenCalled();
    // Should NOT cycle approval mode when shouldBlockTab returns true
    // shouldBlockTab が true を返したときは承認モードを循環させてはならない
    expect(mockConfigInstance.setApprovalMode).not.toHaveBeenCalled();

    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
    });
  });

  // 【補足】上の逆: shouldBlockTab が false なら Windows の Tab で AUTO_EDIT へ切り替わる。
  it('should cycle approval mode on Windows when shouldBlockTab returns false', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', {
      value: 'win32',
    });

    mockConfigInstance.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
    const mockShouldBlockTab = vi.fn(() => false);

    renderHook(() =>
      useAutoAcceptIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
        addItem: vi.fn(),
        shouldBlockTab: mockShouldBlockTab,
      }),
    );

    // Simulate Tab key press on Windows
    // Windows での Tab キー押下を模擬する
    act(() => {
      capturedUseKeypressHandler({
        name: 'tab',
        shift: false,
        ctrl: false,
        meta: false,
      } as Key);
    });

    // Should call shouldBlockTab to check if autocomplete is active
    // 補完が有効かどうか確認するため shouldBlockTab が呼ばれるはず
    expect(mockShouldBlockTab).toHaveBeenCalled();
    // Should cycle approval mode when shouldBlockTab returns false
    // shouldBlockTab が false を返したときは承認モードを循環させるはず
    expect(mockConfigInstance.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.AUTO_EDIT,
    );

    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
    });
  });
});
