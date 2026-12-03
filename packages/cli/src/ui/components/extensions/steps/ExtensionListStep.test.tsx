/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, it, expect, vi } from 'vitest';
import { ExtensionListStep } from './ExtensionListStep.js';
import { KeypressProvider } from '../../../contexts/KeypressContext.js';
import type { Extension } from '@qwen-code/qwen-code-core';
import { ExtensionUpdateState } from '../../../state/extensions.js';

// 【補足】このファイルの役割:
// 拡張機能管理画面の最初のステップ「インストール済み拡張の一覧」（ExtensionListStep.tsx）の
// スナップショットテスト。一覧が空のとき、1 件・複数件のとき、そして各拡張の
// 更新状態（ExtensionUpdateState: 最新 / 更新不可 / 更新あり / 確認中 / エラー）ごとの
// 表示を __snapshots__ と比較して、表示崩れや文言の変化を検出する。
// 更新状態は拡張名 → 状態の Map（extensionsUpdateState）として渡される。

// 【補足】テスト用の Extension を作るファクトリー。有効/無効とバージョンを指定できる。
const createMockExtension = (
  name: string,
  isActive = true,
  version = '1.0.0',
): Extension =>
  ({
    id: name,
    name,
    version,
    path: `/home/user/.qwen/extensions/${name}`,
    isActive,
    installMetadata: {
      type: 'git',
      source: `github:user/${name}`,
    },
    mcpServers: {},
    commands: [],
    skills: [],
    agents: [],
    resolvedSettings: [],
    config: {},
    contextFiles: [],
  }) as unknown as Extension;

describe('ExtensionListStep Snapshots', () => {
  const baseProps = {
    onExtensionSelect: vi.fn(),
  };

  // 【補足】拡張が 1 つも無いときの空表示（案内メッセージ）を固定する。
  it('should render empty state', () => {
    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ExtensionListStep
          extensions={[]}
          extensionsUpdateState={new Map()}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render list with single extension', () => {
    const extensions = [createMockExtension('test-extension', true)];
    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ExtensionListStep
          extensions={extensions}
          extensionsUpdateState={new Map()}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】有効・無効・更新ありが混在する一覧で、各行の状態表示が正しく出し分けられるか。
  it('should render list with multiple extensions', () => {
    const extensions = [
      createMockExtension('active-extension', true),
      createMockExtension('disabled-extension', false),
      createMockExtension('update-available', true),
    ];
    const updateState = new Map([
      ['active-extension', ExtensionUpdateState.UP_TO_DATE],
      ['disabled-extension', ExtensionUpdateState.NOT_UPDATABLE],
      ['update-available', ExtensionUpdateState.UPDATE_AVAILABLE],
    ]);

    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ExtensionListStep
          extensions={extensions}
          extensionsUpdateState={updateState}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】更新確認中（CHECKING_FOR_UPDATES）とエラー（ERROR）という一時的・異常系の
  // 状態も、それぞれ専用の表示になることを固定する。
  it('should render with checking status', () => {
    const extensions = [createMockExtension('checking-extension', true)];
    const updateState = new Map([
      ['checking-extension', ExtensionUpdateState.CHECKING_FOR_UPDATES],
    ]);

    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ExtensionListStep
          extensions={extensions}
          extensionsUpdateState={updateState}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render with error status', () => {
    const extensions = [createMockExtension('error-extension', true)];
    const updateState = new Map([
      ['error-extension', ExtensionUpdateState.ERROR],
    ]);

    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ExtensionListStep
          extensions={extensions}
          extensionsUpdateState={updateState}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });
});
