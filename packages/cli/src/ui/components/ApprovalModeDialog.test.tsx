/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <ApprovalModeDialog />（ApprovalModeDialog.tsx）のテスト。
// 承認モード（ApprovalMode: ツール実行の前にユーザー確認を求めるかの方針。DEFAULT=毎回確認、
// YOLO=全ツールを自動承認 など）を選ぶダイアログが、端末の高さが小さいときでもはみ出さずに表示されるかを検証する。
// 高さが足りないときは、一覧をスクロール表示（▼ 矢印）にしたり、フッターの操作ヒントを隠したりして
// 重要な情報（現在のモード、ワークスペース設定が優先される旨の警告）を優先的に残す。
import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { LoadedSettings } from '../../config/settings.js';
import type { SettingScope } from '../../config/settings.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { ApprovalModeDialog } from './ApprovalModeDialog.js';

// 【補足】テスト用の LoadedSettings を本物のコンストラクタで作る。引数は順に system / systemDefaults /
// user / workspace の各設定ファイル、ワークスペースが信頼済みか、移行済み設定の集合【推測】。
// ワークスペース設定だけを引数で指定できるようにしている。
function createSettings(
  workspaceSettings: Record<string, unknown> = {},
): LoadedSettings {
  return new LoadedSettings(
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    {
      path: '',
      settings: workspaceSettings,
      originalSettings: workspaceSettings,
    },
    true,
    new Set(),
  );
}

// 【補足】描画結果の行数（高さ）を数えるヘルパー。空文字なら 0 行。
function frameHeight(frame: string): number {
  return frame.length === 0 ? 0 : frame.split('\n').length;
}

describe('ApprovalModeDialog', () => {
  // 【補足】複数の高さ（6〜12 行）で、ダイアログ全体が指定行数以内に収まることを確認する。
  it.each([6, 8, 10, 12])(
    'keeps the mode picker within %i rows',
    (availableTerminalHeight) => {
      const { lastFrame } = renderWithProviders(
        <ApprovalModeDialog
          settings={createSettings()}
          currentMode={ApprovalMode.DEFAULT}
          availableTerminalHeight={availableTerminalHeight}
          onSelect={vi.fn<
            (mode: ApprovalMode | undefined, scope: SettingScope) => void
          >()}
        />,
      );

      expect(frameHeight(lastFrame() ?? '')).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
    },
  );

  // 【補足】一覧がスクロールする状態でも、現在選択中のモード（ここでは YOLO）が見える位置に表示される。
  it('keeps the current mode visible when the constrained picker scrolls', () => {
    const { lastFrame } = renderWithProviders(
      <ApprovalModeDialog
        settings={createSettings()}
        currentMode={ApprovalMode.YOLO}
        availableTerminalHeight={8}
        onSelect={vi.fn<
          (mode: ApprovalMode | undefined, scope: SettingScope) => void
        >()}
      />,
    );

    expect(lastFrame() ?? '').toContain('Automatically approve all tools');
  });

  // 【補足】高さ不足で隠れたモードがあるときは、スクロール可能を示す ▼ 矢印を表示する。
  it('shows scroll arrows when constrained height hides approval modes', () => {
    const { lastFrame } = renderWithProviders(
      <ApprovalModeDialog
        settings={createSettings()}
        currentMode={ApprovalMode.DEFAULT}
        availableTerminalHeight={8}
        onSelect={vi.fn<
          (mode: ApprovalMode | undefined, scope: SettingScope) => void
        >()}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(8);
    expect(frame).toContain('▼');
  });

  // 【補足】スクロール矢印を表示する場所を確保するため、フッターの「Use Enter to select」ヒントを隠す。
  it('hides the footer hint when needed to show mode scroll arrows', () => {
    const { lastFrame } = renderWithProviders(
      <ApprovalModeDialog
        settings={createSettings()}
        currentMode={ApprovalMode.DEFAULT}
        availableTerminalHeight={10}
        onSelect={vi.fn<
          (mode: ApprovalMode | undefined, scope: SettingScope) => void
        >()}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(10);
    expect(frame).toContain('▼');
    expect(frame).not.toContain('Use Enter to select');
  });

  // 【補足】ワークスペース設定で承認モードが指定されている場合は「ワークスペースの設定が優先される」警告を出す。
  // 12 行あれば警告とフッターヒントの両方を表示できる。
  it('keeps the workspace priority warning visible when constrained', () => {
    const { lastFrame } = renderWithProviders(
      <ApprovalModeDialog
        settings={createSettings({
          tools: { approvalMode: ApprovalMode.YOLO },
        })}
        currentMode={ApprovalMode.DEFAULT}
        availableTerminalHeight={12}
        onSelect={vi.fn<
          (mode: ApprovalMode | undefined, scope: SettingScope) => void
        >()}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(12);
    expect(frame).toContain('Workspace approval mode exists');
    expect(frame).toContain('Use Enter to select');
  });

  // 【補足】10 行しかない場合は、警告を優先してフッターヒントを隠す。
  it('hides the footer hint to make room for the workspace warning', () => {
    const { lastFrame } = renderWithProviders(
      <ApprovalModeDialog
        settings={createSettings({
          tools: { approvalMode: ApprovalMode.YOLO },
        })}
        currentMode={ApprovalMode.DEFAULT}
        availableTerminalHeight={10}
        onSelect={vi.fn<
          (mode: ApprovalMode | undefined, scope: SettingScope) => void
        >()}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(10);
    expect(frame).toContain('Workspace approval mode exists');
    expect(frame).not.toContain('Use Enter to select');
  });
});
