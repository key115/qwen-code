/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /diff コマンド（commands/diffCommand.ts）が作る作業ツリーの変更統計
// （DiffRenderModel: 変更ファイル数・追加/削除行数・ファイルごとの行）を表示する
// DiffStatsDisplay.tsx のテスト。HistoryItemDisplay.tsx から履歴項目として描画される。
// - ヘッダー（N files changed, +X, -Y）とファイル行の列揃え
// - 未追跡（new）・途中まで（new, partial）・削除（deleted）・バイナリ（binary）・リネーム（old → new）の表示
// - 表示上限を超えたファイルの「…and N more」
// - 制御文字を含む悪意あるファイル名の無害化（端末へのエスケープシーケンス注入対策）
// を検証する。
import { render } from 'ink-testing-library';
import { describe, it, expect } from 'vitest';
import { DiffStatsDisplay } from './DiffStatsDisplay.js';
import type { DiffRenderModel } from '../../types.js';

// 【補足】色指定の ANSI エスケープ（ESC [ ... m）を取り除き、見た目どおりの文字列で比較するためのヘルパー。
function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

describe('DiffStatsDisplay', () => {
  it('renders header and per-file rows aligned in columns', () => {
    const model: DiffRenderModel = {
      filesCount: 2,
      linesAdded: 7,
      linesRemoved: 3,
      hiddenCount: 0,
      rows: [
        {
          filename: 'src/a.ts',
          added: 5,
          removed: 2,
          isBinary: false,
          isUntracked: false,
          isDeleted: false,
          truncated: false,
        },
        {
          filename: 'src/b.ts',
          added: 2,
          removed: 1,
          isBinary: false,
          isUntracked: false,
          isDeleted: false,
          truncated: false,
        },
      ],
    };
    const { lastFrame } = render(<DiffStatsDisplay model={model} />);
    const visible = stripAnsi(lastFrame() ?? '');
    expect(visible).toContain('2 files changed');
    expect(visible).toContain('+7');
    expect(visible).toContain('-3');
    const aRow = visible.split('\n').find((l) => l.endsWith('src/a.ts'))!;
    const bRow = visible.split('\n').find((l) => l.endsWith('src/b.ts'))!;
    // Columns align — "src/a.ts" and "src/b.ts" start at the same offset.
    // 列が揃っている — "src/a.ts" と "src/b.ts" が同じ桁位置から始まる。
    // 【補足】+N/-M の桁数が行ごとに違っても、ファイル名の開始位置が揃うようにパディングされている。
    expect(aRow.indexOf('src/a.ts')).toBe(bRow.indexOf('src/b.ts'));
  });

  it('renders the (new) marker for untracked text files', () => {
    const model: DiffRenderModel = {
      filesCount: 1,
      linesAdded: 3,
      linesRemoved: 0,
      hiddenCount: 0,
      rows: [
        {
          filename: 'notes.md',
          added: 3,
          removed: 0,
          isBinary: false,
          isUntracked: true,
          isDeleted: false,
          truncated: false,
        },
      ],
    };
    const { lastFrame } = render(<DiffStatsDisplay model={model} />);
    const visible = stripAnsi(lastFrame() ?? '');
    expect(visible).toContain('notes.md');
    expect(visible).toContain('(new)');
    expect(visible).not.toContain('(new, partial)');
  });

  // 【補足】巨大な未追跡ファイルは行数の数え上げを途中で打ち切る（truncated）。その場合は
  // 表示した行数が実際より少ない可能性があるので「partial」と明示する。
  it('renders the (new, partial) marker for truncated untracked text files', () => {
    const model: DiffRenderModel = {
      filesCount: 1,
      linesAdded: 10000,
      linesRemoved: 0,
      hiddenCount: 0,
      rows: [
        {
          filename: 'big.log',
          added: 10000,
          removed: 0,
          isBinary: false,
          isUntracked: true,
          isDeleted: false,
          truncated: true,
        },
      ],
    };
    const visible = stripAnsi(
      render(<DiffStatsDisplay model={model} />).lastFrame() ?? '',
    );
    expect(visible).toContain('(new, partial)');
  });

  it('renders the (deleted) marker for tracked files removed from the worktree', () => {
    const model: DiffRenderModel = {
      filesCount: 1,
      linesAdded: 0,
      linesRemoved: 5,
      hiddenCount: 0,
      rows: [
        {
          filename: 'gone.txt',
          added: 0,
          removed: 5,
          isBinary: false,
          isUntracked: false,
          isDeleted: true,
          truncated: false,
        },
      ],
    };
    const visible = stripAnsi(
      render(<DiffStatsDisplay model={model} />).lastFrame() ?? '',
    );
    const row = visible.split('\n').find((l) => l.includes('gone.txt'))!;
    expect(row).toContain('(deleted)');
    expect(row).toContain('-5');
  });

  // 【補足】バイナリファイルは行数の概念がないので +N/-M を出さず、'~' と (binary) で示す。
  it('renders binary rows with a ~ marker and no +N/-M', () => {
    const model: DiffRenderModel = {
      filesCount: 1,
      linesAdded: 0,
      linesRemoved: 0,
      hiddenCount: 0,
      rows: [
        {
          filename: 'img.png',
          isBinary: true,
          isUntracked: false,
          isDeleted: false,
          truncated: false,
        },
      ],
    };
    const visible = stripAnsi(
      render(<DiffStatsDisplay model={model} />).lastFrame() ?? '',
    );
    const rowLine = visible.split('\n').find((l) => l.includes('img.png'))!;
    expect(rowLine).toContain('~');
    expect(rowLine).toContain('(binary)');
    expect(rowLine).not.toMatch(/\+\d/);
  });

  // 【補足】ファイルが多すぎる場合、表示するのは一部の行だけで、残り（hiddenCount）は件数のみ出す。
  // ヘッダーのファイル総数（60）は隠れた分も含めた値であることも確認する。
  it('renders the "…and N more" note when hiddenCount > 0', () => {
    const model: DiffRenderModel = {
      filesCount: 60,
      linesAdded: 100,
      linesRemoved: 20,
      hiddenCount: 59,
      rows: [
        {
          filename: 'src/a.ts',
          added: 1,
          removed: 0,
          isBinary: false,
          isUntracked: false,
          isDeleted: false,
          truncated: false,
        },
      ],
    };
    const visible = stripAnsi(
      render(<DiffStatsDisplay model={model} />).lastFrame() ?? '',
    );
    expect(visible).toContain('60 files changed');
    expect(visible).toMatch(/59 more/);
  });

  it('renders renamed files as `old → new`', () => {
    const model: DiffRenderModel = {
      filesCount: 1,
      linesAdded: 2,
      linesRemoved: 1,
      hiddenCount: 0,
      rows: [
        {
          filename: 'src/new-name.ts',
          oldPath: 'src/old-name.ts',
          added: 2,
          removed: 1,
          isBinary: false,
          isUntracked: false,
          isDeleted: false,
          truncated: false,
        },
      ],
    };
    const visible = stripAnsi(
      render(<DiffStatsDisplay model={model} />).lastFrame() ?? '',
    );
    const row = visible.split('\n').find((l) => l.includes('new-name.ts'))!;
    expect(row).toContain('src/old-name.ts → src/new-name.ts');
  });

  it('sanitizes hostile filenames carrying control characters', () => {
    const model: DiffRenderModel = {
      filesCount: 1,
      linesAdded: 1,
      linesRemoved: 0,
      hiddenCount: 0,
      rows: [
        {
          // A crafted filename with a BEL — sanitizeFilenameForDisplay must
          // escape it to inert text rather than injecting a control byte.
          // BEL（ベル文字 \x07）を仕込んだファイル名 — sanitizeFilenameForDisplay は
          // 制御バイトを端末に流し込むのではなく、無害なテキスト（\u0007）にエスケープしなければならない。
          // 【補足】ファイル名はリポジトリの内容次第で任意なので、制御文字で端末表示を乗っ取られないようにする。
          filename: 'evil\x07.txt',
          added: 1,
          removed: 0,
          isBinary: false,
          isUntracked: false,
          isDeleted: false,
          truncated: false,
        },
      ],
    };
    const visible = stripAnsi(
      render(<DiffStatsDisplay model={model} />).lastFrame() ?? '',
    );
    expect(visible).toContain('evil\\u0007.txt');
    expect(visible).not.toContain('\x07');
  });
});
