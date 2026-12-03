/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルコマンド実行の承認ダイアログ ShellConfirmationDialog
// （packages/cli/src/ui/components/ShellConfirmationDialog.tsx、DialogManager.tsx から表示）のテスト。
// 主眼は「端末の高さが小さいときでも承認の選択肢が画面外に消えないか」で、
// 高さに応じた段階的なレイアウト縮小（コマンド一覧の省略 → 説明文の省略 → 承認選択肢の非表示）を
// 境界値（7/8/9/10/11/12 行）ごとに検証する。
// renderWithProviders は必要な Context Provider（設定・キー入力など）をまとめて用意する共通ヘルパー。
import { renderWithProviders } from '../../test-utils/render.js';
import { describe, it, expect, vi } from 'vitest';
import { ShellConfirmationDialog } from './ShellConfirmationDialog.js';
import { Box } from 'ink';

describe('ShellConfirmationDialog', () => {
  const onConfirm = vi.fn();

  const request = {
    commands: ['ls -la', 'echo "hello"'],
    onConfirm,
  };

  // 【補足】描画結果の行数（＝画面上の高さ）を数えるヘルパー。
  function frameHeight(frame: string): number {
    return frame.length === 0 ? 0 : frame.split('\n').length;
  }

  // 【補足】'cmd-01' 〜 'cmd-10' の 10 個のコマンドを作る。小さい端末に収まらない量を用意し、
  // 省略表示（lines hidden / shell commands hidden）を発生させるため。
  function manyCommands(): string[] {
    return Array.from(
      { length: 10 },
      (_, i) => `cmd-${String(i + 1).padStart(2, '0')}`,
    );
  }

  // 【補足】既定サイズでの描画全体をスナップショットと比較する。
  it('renders correctly', () => {
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog request={request} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】テスト名は「選択時に onConfirm が呼ばれる」だが、実際には選択肢の文言が表示されることだけを
  // 確認している（キー操作による選択はここでは行っていない）。
  it('calls onConfirm with ProceedOnce when "Yes, allow once" is selected', () => {
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog request={request} />,
    );
    const select = lastFrame()!.toString();
    // Simulate selecting the first option
    // This is a simplified way to test the selection
    // 最初の選択肢を選ぶ操作を模擬する
    // これは選択を簡略化してテストする方法である
    expect(select).toContain('Yes, allow once');
  });

  // 【補足】上と同様、「このプロジェクトでは常に許可」の選択肢が表示されることを確認する。
  it('calls onConfirm with ProceedAlwaysProject when "Always allow in this project" is selected', () => {
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog request={request} />,
    );
    const select = lastFrame()!.toString();
    // Simulate selecting the second option
    // 2 番目の選択肢を選ぶ操作を模擬する
    expect(select).toContain('Always allow in this project');
  });

  // 【補足】上と同様、「No (esc)」（キャンセル）の選択肢が表示されることを確認する。
  it('calls onConfirm with Cancel when "No (esc)" is selected', () => {
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog request={request} />,
    );
    const select = lastFrame()!.toString();
    // Simulate selecting the third option
    // 3 番目の選択肢を選ぶ操作を模擬する
    expect(select).toContain('No (esc)');
  });

  // 【補足】高さ 12 行: コマンド一覧は末尾側だけ表示され（cmd-10 は見え cmd-01 は隠れる）、
  // 「lines hidden」の省略表示が出る。選択肢はすべて見えたまま、全体が 12 行以内に収まる。
  it('keeps the choices visible when many commands are shown in a small terminal', () => {
    const availableTerminalHeight = 12;
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog
        request={{
          commands: manyCommands(),
          onConfirm,
        }}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(availableTerminalHeight);
    expect(frame).toContain('Shell Command Execution');
    expect(frame).toContain('following shell commands');
    expect(frame).toContain('Yes, allow once');
    expect(frame).toContain('Always allow in this project');
    expect(frame).toContain('No (esc)');
    expect(frame).toMatch(/lines hidden/);
    expect(frame).toContain('cmd-10');
    expect(frame).not.toContain('cmd-01');
  });

  // 【補足】高さ 10 行: コマンド一覧を表示する余地がなく「shell commands hidden」の通知に置き換わるが、
  // 承認の選択肢はすべて表示される。
  it('keeps choices visible with a hidden-command notice in a very small terminal', () => {
    const availableTerminalHeight = 10;
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog
        request={{
          commands: manyCommands(),
          onConfirm,
        }}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(availableTerminalHeight);
    expect(frame).toContain('Shell Command Execution');
    expect(frame).toContain('Yes, allow once');
    expect(frame).toContain('Always allow in this project');
    expect(frame).toContain('Always allow for this user');
    expect(frame).toContain('No (esc)');
    expect(frame).toContain('shell commands hidden');
  });

  // 【補足】親の Box（height 固定・overflow="hidden"）に包まれた実際のレイアウトでも、
  // 選択肢がはみ出して切り取られないことを検証する。
  it('keeps choices visible when wrapped by the constrained layout box', () => {
    const availableTerminalHeight = 10;
    const { lastFrame } = renderWithProviders(
      <Box height={availableTerminalHeight} overflow="hidden">
        <ShellConfirmationDialog
          request={{
            commands: manyCommands(),
            onConfirm,
          }}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={80}
        />
      </Box>,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(availableTerminalHeight);
    expect(frame).toContain('Shell Command Execution');
    expect(frame).toContain('Yes, allow once');
    expect(frame).toContain('Always allow in this project');
    expect(frame).toContain('Always allow for this user');
    expect(frame).toContain('No (esc)');
    expect(frame).toContain('shell commands hidden');
  });

  // 【補足】高さ 8 行（ダイアログに割り当てられる最小予算の想定）: コマンド一覧は完全に隠し、
  // 通知を出しつつ承認選択肢は残す。MIN_HEIGHT_WITH_HIDDEN_COMMAND_OPTIONS = 8 の境界。
  it('keeps choices visible at the 13-row terminal dialog budget', () => {
    const availableTerminalHeight = 8;
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog
        request={{
          commands: manyCommands(),
          onConfirm,
        }}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(availableTerminalHeight);
    expect(frame).toContain('Shell Command Execution');
    expect(frame).toContain('Yes, allow once');
    expect(frame).toContain('Always allow in this project');
    expect(frame).toContain('Always allow for this user');
    expect(frame).toContain('No (esc)');
    expect(frame).not.toMatch(/lines hidden/);
    expect(frame).not.toContain('cmd-10');
    expect(frame).toContain('shell commands hidden');
  });

  // 【補足】高さ 9 行（固定行数 SHELL_CONFIRMATION_FIXED_ROWS と同じ）: コンパクトレイアウトになり、
  // 説明文と「Do you want to proceed?」を省いて選択肢を優先する。
  it('uses the compact hidden-command layout at the 9-row boundary', () => {
    const availableTerminalHeight = 9;
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog
        request={{
          commands: manyCommands(),
          onConfirm,
        }}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(availableTerminalHeight);
    expect(frame).toContain('Shell Command Execution');
    expect(frame).not.toContain('following shell commands');
    expect(frame).not.toContain('Do you want to proceed?');
    expect(frame).toContain('Yes, allow once');
    expect(frame).toContain('Always allow in this project');
    expect(frame).toContain('Always allow for this user');
    expect(frame).toContain('No (esc)');
    expect(frame).toContain('shell commands hidden');
    expect(frame).not.toContain('cmd-10');
  });

  // 【補足】高さ 11 行（固定 9 行 + 一覧用 2 行）: コマンドのプレビューを表示できる最小の高さ。
  it('shows the command preview at the 11-row boundary', () => {
    const availableTerminalHeight = 11;
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog
        request={{
          commands: manyCommands(),
          onConfirm,
        }}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(availableTerminalHeight);
    expect(frame).toContain('Shell Command Execution');
    expect(frame).toContain('following shell commands');
    expect(frame).toContain('Do you want to proceed?');
    expect(frame).toMatch(/lines hidden/);
    expect(frame).toContain('cmd-10');
    expect(frame).not.toContain('shell commands hidden');
  });

  // 【補足】高さ 7 行: 隠れたコマンドを確認できないまま承認させるのは危険なので、
  // 承認系（Yes / Always allow）の選択肢を出さず「No (esc)」だけを残し、端末のリサイズを促す。
  it('requires resizing before approval when hidden commands and approvals cannot both fit', () => {
    const availableTerminalHeight = 7;
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog
        request={{
          commands: manyCommands(),
          onConfirm,
        }}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frameHeight(frame)).toBeLessThanOrEqual(availableTerminalHeight);
    expect(frame).toContain('Shell Command Execution');
    expect(frame).toContain('shell commands hidden');
    expect(frame).not.toContain('Yes, allow once');
    expect(frame).not.toContain('Always allow in this project');
    expect(frame).not.toContain('Always allow for this user');
    expect(frame).toContain('No (esc)');
  });

  // 【補足】コマンド文字列中のバッククォートや * が Markdown として装飾（コード表示・強調）されず、
  // そのまま表示されることを検証する。ユーザーが実行内容を正確に確認できるようにするため。
  it('renders shell command text literally without inline markdown formatting', () => {
    const command = 'echo `danger` *literal*';
    const { lastFrame } = renderWithProviders(
      <ShellConfirmationDialog
        request={{
          commands: [command],
          onConfirm,
        }}
      />,
    );

    expect(lastFrame() ?? '').toContain(command);
  });
});
