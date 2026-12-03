/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { vi } from 'vitest';
import { useUIState } from '../../contexts/UIStateContext.js';
import { ExtensionUpdateState } from '../../state/extensions.js';
import { ExtensionsList } from './ExtensionsList.js';
import { createMockCommandContext } from '../../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: `/extensions list` などで表示される拡張機能一覧（ExtensionsList.tsx）の表示テスト。
// 拡張機能の名前・バージョン・有効状態と、更新状態（確認中/更新中/更新あり/要再起動/エラー/最新）の
// 表示文言を検証する。ExtensionsList は useUIState() から拡張機能一覧と更新状態を読むため、
// UIStateContext モジュールごとモックして、テストごとに好きな値を返させている。
// 【補足】このファイルは describe/it/beforeEach を import していない。vitest の globals 設定で
// グローバルに使えるようになっているため（Java の static import が暗黙に済んでいるイメージ）。
vi.mock('../../contexts/UIStateContext.js');

const mockUseUIState = vi.mocked(useUIState);

const mockExtensions = [
  { name: 'ext-one', version: '1.0.0', isActive: true },
  { name: 'ext-two', version: '2.1.0', isActive: true },
];

describe('<ExtensionsList />', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】useUIState() の戻り値を差し替えるヘルパー。拡張機能一覧は config.getExtensions() 経由で、
  // 更新状態は extensionsUpdateState（拡張機能名 → 状態の Map）で渡す。
  // `as never` は、UIState の全プロパティを用意しなくても型エラーにしないための強制キャスト。
  const mockUIState = (
    extensions: unknown[],
    extensionsUpdateState: Map<string, ExtensionUpdateState>,
  ) => {
    mockUseUIState.mockReturnValue({
      commandContext: createMockCommandContext({
        services: {
          config: {
            getExtensions: () => extensions,
          },
        },
      }),
      extensionsUpdateState,
      // Add other required properties from UIState if needed by the component
      // 【訳】コンポーネントが UIState の他のプロパティを必要とするなら、ここに追加する。
    } as never);
  };

  // 【補足】拡張機能がない場合の空表示。
  it('should render "No extensions installed." if there are no extensions', () => {
    mockUIState([], new Map());
    const { lastFrame } = render(<ExtensionsList />);
    expect(lastFrame()).toContain('No extensions installed.');
  });

  it('should render a list of extensions with their version and status', () => {
    mockUIState(mockExtensions, new Map());
    const { lastFrame } = render(<ExtensionsList />);
    const output = lastFrame();
    expect(output).toContain('ext-one (v1.0.0) - active');
    expect(output).toContain('ext-two (v2.1.0) - active');
  });

  // 【補足】更新状態の Map に登録がない拡張機能は「(unknown state)」と表示されること。
  it('should display "unknown state" if an extension has no update state', () => {
    mockUIState([mockExtensions[0]], new Map());
    const { lastFrame } = render(<ExtensionsList />);
    expect(lastFrame()).toContain('(unknown state)');
  });

  // 【補足】更新状態ごとの期待表示の一覧。下の for ループで状態ごとに 1 つずつ it を生成する
  // （データ駆動テスト。JUnit の @ParameterizedTest に相当）。
  const stateTestCases = [
    {
      state: ExtensionUpdateState.CHECKING_FOR_UPDATES,
      expectedText: '(checking for updates)',
    },
    {
      state: ExtensionUpdateState.UPDATING,
      expectedText: '(updating)',
    },
    {
      state: ExtensionUpdateState.UPDATE_AVAILABLE,
      expectedText: '(update available)',
    },
    {
      state: ExtensionUpdateState.UPDATED_NEEDS_RESTART,
      expectedText: '(updated, needs restart)',
    },
    {
      state: ExtensionUpdateState.ERROR,
      expectedText: '(error)',
    },
    {
      state: ExtensionUpdateState.UP_TO_DATE,
      expectedText: '(up to date)',
    },
  ];

  for (const { state, expectedText } of stateTestCases) {
    it(`should correctly display the state: ${state}`, () => {
      const updateState = new Map([[mockExtensions[0].name, state]]);
      mockUIState([mockExtensions[0]], updateState);
      const { lastFrame } = render(<ExtensionsList />);
      expect(lastFrame()).toContain(expectedText);
    });
  }
});
