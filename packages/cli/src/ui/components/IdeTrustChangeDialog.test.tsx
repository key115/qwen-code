/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import * as processUtils from '../../utils/processUtils.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { IdeTrustChangeDialog } from './IdeTrustChangeDialog.js';

// 【補足】このファイルの役割: IdeTrustChangeDialog の単体テスト。IDE（VS Code 等）との接続や
// IDE 側のワークスペース信頼設定が変わると、Qwen Code のフォルダ信頼状態も変わるため、
// 「'r' を押して再起動し変更を反映して」と促すダイアログを出す。ここでは理由（reason）ごとの
// 文言と、r/R キーで relaunchApp（CLI の再起動）が呼ばれ、他のキーでは呼ばれないことを検証する。
// vi.spyOn は既存関数に「呼び出し記録」を付ける（スパイ）。

describe('IdeTrustChangeDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】以下 3 件: 理由ごとの文言。CONNECTION_CHANGE は IDE 接続の変化、TRUST_CHANGE は
  // IDE 側の信頼設定の変化、NONE は理由不明時の汎用文言。CONNECTION_CHANGE の確認で
  // 「Qwen」と「Code and apply...」を分けているのは、端末幅で文言が折り返されるため。
  it('renders the correct message for CONNECTION_CHANGE', () => {
    const { lastFrame } = renderWithProviders(
      <IdeTrustChangeDialog reason="CONNECTION_CHANGE" />,
    );

    const frameText = lastFrame();
    expect(frameText).toContain(
      'Workspace trust has changed due to a change in the IDE connection.',
    );
    expect(frameText).toContain("Press 'r' to restart Qwen");
    expect(frameText).toContain('Code and apply the changes.');
  });

  it('renders the correct message for TRUST_CHANGE', () => {
    const { lastFrame } = renderWithProviders(
      <IdeTrustChangeDialog reason="TRUST_CHANGE" />,
    );

    const frameText = lastFrame();
    expect(frameText).toContain(
      'Workspace trust has changed due to a change in the IDE trust.',
    );
    expect(frameText).toContain("Press 'r' to restart Qwen Code");
  });

  it('renders a generic message for NONE reason', () => {
    const { lastFrame } = renderWithProviders(
      <IdeTrustChangeDialog reason="NONE" />,
    );

    const frameText = lastFrame();
    expect(frameText).toContain('Workspace trust has changed.');
  });

  // 【補足】以下 3 件: 再起動キーの判定。小文字 r・大文字 R の両方で再起動し、
  // それ以外のキー（a）では再起動しないこと。
  it('calls relaunchApp when "r" is pressed', () => {
    const relaunchAppSpy = vi.spyOn(processUtils, 'relaunchApp');
    const { stdin } = renderWithProviders(
      <IdeTrustChangeDialog reason="NONE" />,
    );

    stdin.write('r');

    expect(relaunchAppSpy).toHaveBeenCalledTimes(1);
  });

  it('calls relaunchApp when "R" is pressed', () => {
    const relaunchAppSpy = vi.spyOn(processUtils, 'relaunchApp');
    const { stdin } = renderWithProviders(
      <IdeTrustChangeDialog reason="CONNECTION_CHANGE" />,
    );

    stdin.write('R');

    expect(relaunchAppSpy).toHaveBeenCalledTimes(1);
  });

  it('does not call relaunchApp when another key is pressed', async () => {
    const relaunchAppSpy = vi.spyOn(processUtils, 'relaunchApp');
    const { stdin } = renderWithProviders(
      <IdeTrustChangeDialog reason="CONNECTION_CHANGE" />,
    );

    stdin.write('a');

    // Give it a moment to ensure no async actions are triggered
    // 非同期の処理が起動されないことを確かめるため、少し（50ms）待つ
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(relaunchAppSpy).not.toHaveBeenCalled();
  });
});
