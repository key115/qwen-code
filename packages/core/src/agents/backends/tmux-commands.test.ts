/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/backends/tmux-commands.ts の parseTmuxListPanes() の単体テスト。
// tmuxListPanes() は `tmux list-panes -F '#{pane_id} #{pane_dead} #{pane_dead_status}'` を実行し、
// その出力（1 行 1 ペイン、「ペイン ID・終了済みか(0/1)・終了コード」の空白区切り）を本関数で解析する。
// TmuxBackend（src/agents/backends/TmuxBackend.ts）が、エージェントを動かしているペインの生死や
// 終了コードを監視するために使う。tmux を起動せず、文字列の解析だけを検証する。
import { describe, it, expect } from 'vitest';
import { parseTmuxListPanes } from './tmux-commands.js';

// 【補足】正常系（実行中・終了済み・複数行）、空入力、フィールド不足の行のスキップ、
// 3 番目のフィールド欠落時の既定値、余分な空白への耐性を順に確認している。
describe('parseTmuxListPanes', () => {
  it('parses a single running pane', () => {
    const output = '%0 0 0\n';
    const result = parseTmuxListPanes(output);
    expect(result).toEqual([{ paneId: '%0', dead: false, deadStatus: 0 }]);
  });

  it('parses a single dead pane with exit code', () => {
    const output = '%1 1 42\n';
    const result = parseTmuxListPanes(output);
    expect(result).toEqual([{ paneId: '%1', dead: true, deadStatus: 42 }]);
  });

  it('parses multiple panes with mixed statuses', () => {
    const output = '%0 0 0\n%1 1 1\n%2 0 0\n%3 1 137\n';
    const result = parseTmuxListPanes(output);
    expect(result).toEqual([
      { paneId: '%0', dead: false, deadStatus: 0 },
      { paneId: '%1', dead: true, deadStatus: 1 },
      { paneId: '%2', dead: false, deadStatus: 0 },
      { paneId: '%3', dead: true, deadStatus: 137 },
    ]);
  });

  it('returns empty array for empty output', () => {
    expect(parseTmuxListPanes('')).toEqual([]);
  });

  it('returns empty array for whitespace-only output', () => {
    expect(parseTmuxListPanes('  \n  \n')).toEqual([]);
  });

  it('skips lines with insufficient fields', () => {
    const output = '%0\n%1 1 0\n';
    const result = parseTmuxListPanes(output);
    expect(result).toEqual([{ paneId: '%1', dead: true, deadStatus: 0 }]);
  });

  it('defaults deadStatus to 0 when missing', () => {
    // tmux might omit the third field when pane is alive
    //
    // 日本語
    // ペインのプロセスが実行中の場合、tmux は 3 番目のフィールドを省くことがあります。
    const output = '%0 0\n';
    const result = parseTmuxListPanes(output);
    expect(result).toEqual([{ paneId: '%0', dead: false, deadStatus: 0 }]);
  });

  it('handles extra whitespace gracefully', () => {
    const output = '  %5   1   99  \n';
    const result = parseTmuxListPanes(output);
    expect(result).toEqual([{ paneId: '%5', dead: true, deadStatus: 99 }]);
  });
});
