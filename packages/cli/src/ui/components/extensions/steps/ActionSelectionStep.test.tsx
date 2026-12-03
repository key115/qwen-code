/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, it, expect, vi } from 'vitest';
import { ActionSelectionStep } from './ActionSelectionStep.js';
import { KeypressProvider } from '../../../contexts/KeypressContext.js';
import type { Extension } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割:
// 拡張機能管理画面で 1 つの拡張を選んだ後に表示される「操作の選択」ステップ
// （ActionSelectionStep.tsx: 有効化/無効化・更新・アンインストール等のメニュー）の
// スナップショットテスト。拡張の状態（有効/無効、更新の有無、未選択）ごとに
// 表示されるメニュー項目が変わるので、その描画結果を __snapshots__ と比較して
// 意図しない表示の変化を検出する。
// KeypressProvider で包むのは、コンポーネント内部のキー入力フックがこの Context を必要とするため。

// 【補足】テスト用の Extension を作るファクトリー。isActive で有効/無効を切り替える。
// `as unknown as Extension` は必要なフィールドだけ持つオブジェクトを Extension 型として扱う二段キャスト。
const createMockExtension = (name: string, isActive = true): Extension =>
  ({
    id: name,
    name,
    version: '1.0.0',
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

describe('ActionSelectionStep Snapshots', () => {
  // 【補足】全テスト共通のコールバック props。描画結果だけを見るので中身は空のモックでよい。
  const baseProps = {
    onNavigateToStep: vi.fn(),
    onNavigateBack: vi.fn(),
    onActionSelect: vi.fn(),
  };

  // 【補足】以下 5 件は、状態の組み合わせごとのメニュー表示をスナップショットで固定する:
  // 有効・更新なし / 無効 / 更新あり / 無効かつ更新あり / 拡張未選択（null）。
  // 未選択のケースは、選択前に描画されてもクラッシュしないことの確認も兼ねる。
  it('should render for active extension without update', () => {
    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ActionSelectionStep
          selectedExtension={createMockExtension('active-ext', true)}
          hasUpdateAvailable={false}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render for disabled extension', () => {
    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ActionSelectionStep
          selectedExtension={createMockExtension('disabled-ext', false)}
          hasUpdateAvailable={false}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render for extension with update available', () => {
    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ActionSelectionStep
          selectedExtension={createMockExtension('update-ext', true)}
          hasUpdateAvailable={true}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render for disabled extension with update', () => {
    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ActionSelectionStep
          selectedExtension={createMockExtension('disabled-update-ext', false)}
          hasUpdateAvailable={true}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render with no extension selected', () => {
    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <ActionSelectionStep
          selectedExtension={null}
          hasUpdateAvailable={false}
          {...baseProps}
        />
      </KeypressProvider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });
});
