/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  setTuiRendererOfRecord,
  getTuiRendererOfRecord,
} from './tui-renderer-of-record.js';

// 【補足】このファイルの役割: tui-renderer-of-record.ts（実際に起動した TUI レンダラー
// 'ink' / 'opentui' をモジュール内の変数に記録し、後から読み出す小さな状態保持モジュール）の単体テスト。
// 記録値は systemInfo.ts の agentLoop 行（/about 等）で「今どのレンダラーで動いているか」の表示に使われる。

describe('tui-renderer-of-record', () => {
  // The module starts empty; this must run before any setter so the absence
  // assertion reads the real initial state, not a value a sibling recorded.
  //
  // 日本語
  // モジュールは空の状態で始まる。このテストはどのセッター呼び出しよりも先に実行する必要がある。
  // そうすれば「未記録」の検証が、隣のテストが記録した値ではなく本当の初期状態を読むことになる。
  // 【補足】vitest は同一ファイル内の it を記述順に実行し、モジュール状態はテスト間で共有されるため、
  // このテストの並び順自体が意味を持っている。
  it('is undefined before a renderer is recorded', () => {
    expect(getTuiRendererOfRecord()).toBeUndefined();
  });

  it('returns the renderer that was recorded, including overwrites', () => {
    setTuiRendererOfRecord('ink');
    expect(getTuiRendererOfRecord()).toBe('ink');
    // A requested OpenTUI that boots after an earlier ink record must win.
    // 先に ink が記録された後で、要求された OpenTUI が起動した場合は OpenTUI の記録が優先（上書き）されなければならない。
    setTuiRendererOfRecord('opentui');
    expect(getTuiRendererOfRecord()).toBe('opentui');
  });
});
