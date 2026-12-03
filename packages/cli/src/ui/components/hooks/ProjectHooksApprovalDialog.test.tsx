/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { Box } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../../test-utils/render.js';
import {
  PROJECT_HOOKS_DIALOG_DESCRIPTION,
  ProjectHooksApprovalChoice,
  ProjectHooksApprovalDialog,
  fitProjectHooksDescription,
  layoutProjectHooksLines,
} from './ProjectHooksApprovalDialog.js';

// 【補足】このファイルの役割:
// ワークスペースの .qwen/settings.json に未信頼のフックが書かれているとき、起動時に
// 「これらのフックを承認するか」を尋ねるダイアログ（ProjectHooksApprovalDialog.tsx）のテスト。
// リポジトリを clone しただけで任意のコマンドが実行されないようにするセキュリティ上の確認画面で、
// 主に次を検証する:
// 1. 端末が低くても「Approve these hooks」「Reject」の選択肢は必ず画面内に残す
//    （フック一覧の方を「… and N more」で切り詰め、説明文も必要なら削る）
// 2. layoutProjectHooksLines / fitProjectHooksDescription のレイアウト計算（行数の予算配分）
// 3. Enter / ↓+Enter / Esc がそれぞれ APPROVE / REJECT / DISMISS を通知すること

// 【補足】実アプリと同じく、幅は「端末幅 - 4（最大 100）」で左右に 2 桁の余白を取った Box の中に置く。
// height を省略すると高さ無制限（全フックを表示）になる。
/** The dialog inside the main-area box `DefaultAppLayout` gives it. （DefaultAppLayout がダイアログに与えるメイン領域の箱の中に配置して描画する） */
const renderAt = (lines: string[], width: number, height?: number) =>
  renderWithProviders(
    <Box width={Math.min(width - 4, 100)} marginX={2}>
      <ProjectHooksApprovalDialog
        lines={lines}
        terminalWidth={width}
        availableTerminalHeight={height}
        onSelect={vi.fn()}
      />
    </Box>,
  );

// 【補足】ダイアログに並べるフックの説明行 30 件（「イベント名  コマンド」の形式）。
// 多めに用意して、高さが足りないときの切り詰めを発生させる。
const lines = Array.from(
  { length: 30 },
  (_, i) => `SessionStart  hook-${i}.sh`,
);

describe('ProjectHooksApprovalDialog', () => {
  it('lists every hook when the height is unconstrained', () => {
    const frame = renderAt(lines.slice(0, 2), 80).lastFrame() ?? '';
    expect(frame).toContain('Untrusted hooks in .qwen/settings.json');
    expect(frame).toContain('hook-0.sh');
    expect(frame).toContain('hook-1.sh');
    expect(frame).toContain('Approve these hooks');
  });

  // 【補足】さまざまな端末サイズ（幅 x 高さ）で、描画の行数が高さ以内に収まり、
  // 承認・拒否の両方の選択肢が表示され、一覧が「… and N more」で切り詰められること。
  // 選択肢が画面外に押し出されると、ユーザーは承認も拒否もできなくなってしまう。
  it.each([
    [80, 11],
    [80, 12],
    [80, 16],
    [80, 20],
    [80, 24],
    [40, 24],
    [100, 18],
  ])(
    'keeps both options on screen at %ix%i, capping the list',
    (width, height) => {
      const frame = renderAt(lines, width, height).lastFrame() ?? '';
      expect(frame.split('\n').length).toBeLessThanOrEqual(height);
      expect(frame).toContain('Approve these hooks');
      expect(frame).toContain('Reject');
      expect(frame).toMatch(/… and \d+ more/);
    },
  );

  it('clips the description, not the options, on a short terminal', () => {
    // The real frame budgets terminalHeight - 5 rows; at 80x16 that is 11,
    // less than the fixed chrome plus the full description.
    // （訳）実際の画面枠は terminalHeight - 5 行を予算とする。80x16 ならそれは 11 行で、
    // 固定の枠部分（chrome: 見出し・選択肢・ヒント等）と説明文全体を足した行数より少ない。
    // 【補足】その場合は説明文（"This workspace declares hooks" で始まる文）の方を削り、
    // 選択肢（Reject 等）は残す。
    const frame = renderAt(lines, 80, 11).lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(11);
    expect(frame).toContain('Reject');
    expect(frame).not.toContain('This workspace declares hooks');
  });

  // 【補足】layoutProjectHooksLines(行一覧, ヘッダー, 幅, 高さ) が返す表示行数のテスト。
  // 高さ無制限なら 30 行全部、余裕があれば 25 行、枠ぎりぎり・枠より低い場合でも最低 1 行。
  // 切り詰めたときは最後の 1 行が「… and <残り件数> more (see .qwen/settings.json)」になり、
  // その 1 行も枠を使うので残り件数は lines.length - rows + 1 になる。
  it.each([
    ['unconstrained', undefined, 30],
    ['roomy', 40, 25],
    ['one row past the chrome', 16, 1],
    ['shorter than the chrome', 6, 1],
  ])('lays out the list when %s', (_label, height, rows) => {
    // Chrome at 80 columns: 9 fixed rows, the title and a 5-row description.
    // （訳）80 桁での枠部分: 固定の 9 行、タイトル、5 行の説明文。
    // 【補足】'word ' を 64 回繰り返した 320 文字は、80 桁で折り返すと約 5 行になる。
    const header = ['title', `${'word '.repeat(64)}`];
    const shown = layoutProjectHooksLines(lines, header, 80, height);
    expect(shown).toHaveLength(rows);
    if (rows < lines.length) {
      expect(shown.at(-1)).toBe(
        `… and ${lines.length - rows + 1} more (see .qwen/settings.json)`,
      );
    }
  });

  // 【補足】1 件が非常に長い（250 文字超）フック行は、折り返して何行も使わず 1 行に切り詰め、
  // 「… [+N chars]」の印で省略を示すこと。折り返すと選択肢が画面外に押し出される恐れがある。
  it('cuts a long hook to one row with a marker', () => {
    const long = lines.map((line) => `${line} ${'x'.repeat(250)}`);
    const frame = renderAt(long, 80, 24).lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(24);
    expect(frame).toMatch(/… \[\+\d+ chars\]/);
    expect(frame).toContain('Reject');
  });

  it.each([
    [ProjectHooksApprovalChoice.APPROVE, ['\r']],
    [ProjectHooksApprovalChoice.REJECT, ['\u001b[B', '\r']],
  ])('emits %s for its row', async (choice, keys) => {
    // 【補足】先頭行（Approve）は Enter だけ、2 行目（Reject）は ↓ + Enter で選ばれ、
    // onSelect がちょうど 1 回、対応する選択値で呼ばれること。
    // キーごとに setTimeout(0) で待つのは、キー入力の処理（非同期）を 1 つずつ完了させるため。
    const onSelect = vi.fn();
    const { stdin } = renderWithProviders(
      <ProjectHooksApprovalDialog
        lines={lines.slice(0, 1)}
        terminalWidth={80}
        onSelect={onSelect}
      />,
    );
    for (const key of keys) {
      act(() => {
        stdin.write(key);
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(choice);
  });

  // 【補足】Esc は「拒否」とは別の DISMISS（判断を保留して閉じる）として通知されること。
  // 拒否扱いにすると、ユーザーが閉じただけなのに拒否が記録されてしまう。
  it('dismisses on Esc without choosing reject', async () => {
    const onSelect = vi.fn();
    const { stdin } = renderWithProviders(
      <ProjectHooksApprovalDialog
        lines={lines.slice(0, 1)}
        terminalWidth={80}
        onSelect={onSelect}
      />,
    );
    act(() => {
      stdin.write('\u001b');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onSelect).toHaveBeenCalledWith(ProjectHooksApprovalChoice.DISMISS);
  });

  // 【補足】説明文を高さの予算に合わせて行単位で切り詰める fitProjectHooksDescription のテスト。
  // 高さ無制限なら全文、予算 0 なら空文字、予算 3 行なら先頭から 3 行、十分あれば全文
  // （改行を空白に戻すと元の文と一致する）を返すことを確認する。
  describe('fitProjectHooksDescription', () => {
    it('keeps the full description when unconstrained', () => {
      expect(
        fitProjectHooksDescription(
          PROJECT_HOOKS_DIALOG_DESCRIPTION,
          80,
          undefined,
        ),
      ).toBe(PROJECT_HOOKS_DIALOG_DESCRIPTION);
    });

    it('cuts rows to the budget the chrome and one list row leave', () => {
      // At 80 columns the title takes one row, so the budget is height - 11.
      // （訳）80 桁ではタイトルが 1 行を使うので、説明文の予算は height - 11 行。
      // 【補足】高さ 11 → 予算 0 行（空文字）、高さ 14 → 予算 3 行。
      expect(
        fitProjectHooksDescription(PROJECT_HOOKS_DIALOG_DESCRIPTION, 80, 11),
      ).toBe('');
      const three = fitProjectHooksDescription(
        PROJECT_HOOKS_DIALOG_DESCRIPTION,
        80,
        14,
      );
      expect(three.split('\n')).toHaveLength(3);
      expect(
        PROJECT_HOOKS_DIALOG_DESCRIPTION.startsWith(three.split('\n')[0]),
      ).toBe(true);
      const full = fitProjectHooksDescription(
        PROJECT_HOOKS_DIALOG_DESCRIPTION,
        80,
        40,
      );
      expect(full.replace(/\n/g, ' ')).toBe(PROJECT_HOOKS_DIALOG_DESCRIPTION);
    });
  });
});
