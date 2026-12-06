/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { ToolDisplayNames, ToolNames } from '@qwen-code/qwen-code-core';
import { TOOL_DISPLAY_BY_NAME } from './tool-display-map.js';

// 【補足】このファイルの役割: tool-display-map.ts の TOOL_DISPLAY_BY_NAME（内部ツール名 →
// UI 表示名の対応表）を検証するテスト。
// この表は ToolMessage.tsx、InlineParallelAgentsDisplay.tsx、
// background-view/LiveAgentPanel.tsx などで、ツール名を人が読める名前（例: Shell）に変えるために使われる。
// core パッケージの ToolNames（内部名）と ToolDisplayNames（表示名）が食い違うと
// UI に内部名がそのまま出てしまうため、その「ずれ（drift）」を CI で検知するのが主目的。

describe('TOOL_DISPLAY_BY_NAME', () => {
  // 【補足】代表的な数件について、内部名から表示名へ正しく変換されることを確認する。
  it('maps internal tool names to their user-facing display names', () => {
    expect(TOOL_DISPLAY_BY_NAME['run_shell_command']).toBe('Shell');
    expect(TOOL_DISPLAY_BY_NAME['glob']).toBe('Glob');
    expect(TOOL_DISPLAY_BY_NAME['read_file']).toBe('ReadFile');
  });

  it('has a display name for every enumerated tool (no drift)', () => {
    // The four subagent-activity surfaces fall back to the raw internal
    // name via `?? name`, so a missing display would silently leak
    // `run_shell_command` into the UI. Assert parity here so drift between
    // core's ToolNames and ToolDisplayNames fails in CI instead.
    //
    // 日本語
    // サブエージェントの活動を表示する 4 つの画面は、表示名が無いと `?? name` で
    // 内部名にフォールバックする。そのため表示名が欠けていると `run_shell_command` のような
    // 内部名が黙って UI に漏れてしまう。ここで両者の一致を検証し、core の ToolNames と
    // ToolDisplayNames のずれを（実行時ではなく）CI の失敗として検出する。
    // 【補足】`Object.keys(...) as Array<keyof typeof ToolNames>` は、Object.keys が
    // string[] を返すため、キー型に絞り込む TypeScript の型アサーション（Java のキャストに近いが実行時の変換はしない）。
    // expect の第 2 引数は失敗時に表示されるメッセージ。
    for (const key of Object.keys(ToolNames) as Array<keyof typeof ToolNames>) {
      const internalName = ToolNames[key];
      expect(
        TOOL_DISPLAY_BY_NAME[internalName],
        `no display name for tool "${internalName}"`,
      ).toBe(ToolDisplayNames[key]);
      expect(TOOL_DISPLAY_BY_NAME[internalName]).toBeDefined();
    }
  });
});
