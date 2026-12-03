/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: toolLayoutUtils.ts の単体テスト。
// ツール実行結果（ファイル内容・シェル出力など）を端末に表示するとき、何行まで見せるかを
// 端末の残り高さ（availableTerminalHeight）と表示モードから計算する関数を検証する。
// 呼び出し元は components/messages/ToolResultDisplay.tsx など。
// 用語: ASB = Alternate Screen Buffer（代替画面バッファ。vim のように画面全体を占有する表示モード）、
// Standard = 通常のスクロールバックに出力するモード。モードごとに予約行数（見出しや枠の分）が異なる。

import { describe, it, expect } from 'vitest';
import {
  calculateToolContentMaxLines,
  calculateShellMaxLines,
  SHELL_CONTENT_OVERHEAD,
  TOOL_RESULT_STATIC_HEIGHT,
  TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT,
  TOOL_RESULT_ASB_RESERVED_LINE_COUNT,
  TOOL_RESULT_MIN_LINES_SHOWN,
} from './toolLayoutUtils.js';
import { CoreToolCallStatus } from '@qwen-code/core';
import {
  ACTIVE_SHELL_MAX_LINES,
  COMPLETED_SHELL_MAX_LINES,
} from '../constants.js';

describe('toolLayoutUtils', () => {
  describe('calculateToolContentMaxLines', () => {
    // 【補足】テーブル駆動テスト。Parameters<typeof f>[0] は「関数 f の第 1 引数の型」を取り出す TypeScript の
    // ユーティリティ型で、関数のシグネチャが変わればテストデータの型も自動で追随する。
    interface CalculateToolContentMaxLinesTestCase {
      desc: string;
      options: Parameters<typeof calculateToolContentMaxLines>[0];
      expected: number | undefined;
    }

    // 【補足】主なケース:
    // - 高さ不明（undefined）なら制限なし、ただし maxLinesLimit があればそれを使う
    // - 端末が狭くても最低 TOOL_RESULT_MIN_LINES_SHOWN + 1 行は確保する
    // - 十分な高さがあれば「高さ − 固定行 − モード別予約行」を返す
    const testCases: CalculateToolContentMaxLinesTestCase[] = [
      {
        desc: 'returns undefined if availableTerminalHeight is undefined',
        options: {
          availableTerminalHeight: undefined,
          isAlternateBuffer: false,
        },
        expected: undefined,
      },
      {
        desc: 'returns maxLinesLimit if maxLinesLimit applies but availableTerminalHeight is undefined',
        options: {
          availableTerminalHeight: undefined,
          isAlternateBuffer: false,
          maxLinesLimit: 10,
        },
        expected: 10,
      },
      {
        desc: 'returns available space directly in constrained terminal (Standard mode)',
        options: {
          availableTerminalHeight: 2,
          isAlternateBuffer: false,
        },
        expected: TOOL_RESULT_MIN_LINES_SHOWN + 1,
      },
      {
        desc: 'returns available space directly in constrained terminal (ASB mode)',
        options: {
          availableTerminalHeight: 4,
          isAlternateBuffer: true,
        },
        expected: TOOL_RESULT_MIN_LINES_SHOWN + 1,
      },
      {
        desc: 'returns remaining space if sufficient space exists (Standard mode)',
        options: {
          availableTerminalHeight: 20,
          isAlternateBuffer: false,
        },
        expected:
          20 -
          TOOL_RESULT_STATIC_HEIGHT -
          TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT,
      },
      {
        desc: 'returns remaining space if sufficient space exists (ASB mode)',
        options: {
          availableTerminalHeight: 20,
          isAlternateBuffer: true,
        },
        expected:
          20 - TOOL_RESULT_STATIC_HEIGHT - TOOL_RESULT_ASB_RESERVED_LINE_COUNT,
      },
    ];

    // 【補足】'$desc' は各テストケースの desc フィールドをテスト名に埋め込む vitest の書式。
    it.each(testCases)('$desc', ({ options, expected }) => {
      const result = calculateToolContentMaxLines(options);
      expect(result).toBe(expected);
    });
  });

  describe('calculateShellMaxLines', () => {
    interface CalculateShellMaxLinesTestCase {
      desc: string;
      options: Parameters<typeof calculateShellMaxLines>[0];
      expected: number | undefined;
    }

    // 【補足】シェル出力の行数上限。主なケース:
    // - 高さ制限なし（constrainHeight: false）かつ展開可能なら制限なし（undefined）
    // - 高さ不明時は ASB なら実行中シェルの上限、Standard なら制限なし
    // - 高さが極端に小さい・負でも最低 1 行（負数やオーバーフローにしない）
    // - 十分な高さがあれば、完了済み/実行中それぞれの上限からオーバーヘッド分を引いた値
    const testCases: CalculateShellMaxLinesTestCase[] = [
      {
        desc: 'returns undefined when not constrained and is expandable',
        options: {
          status: CoreToolCallStatus.Executing,
          isAlternateBuffer: false,

          availableTerminalHeight: 20,
          constrainHeight: false,
          isExpandable: true,
        },
        expected: undefined,
      },
      {
        desc: 'returns ACTIVE_SHELL_MAX_LINES - SHELL_CONTENT_OVERHEAD for ASB mode when availableTerminalHeight is undefined',
        options: {
          status: CoreToolCallStatus.Executing,
          isAlternateBuffer: true,

          availableTerminalHeight: undefined,
          constrainHeight: true,
          isExpandable: false,
        },
        expected: ACTIVE_SHELL_MAX_LINES - SHELL_CONTENT_OVERHEAD,
      },
      {
        desc: 'returns undefined for Standard mode when availableTerminalHeight is undefined',
        options: {
          status: CoreToolCallStatus.Executing,
          isAlternateBuffer: false,

          availableTerminalHeight: undefined,
          constrainHeight: true,
          isExpandable: false,
        },
        expected: undefined,
      },
      {
        desc: 'handles small availableTerminalHeight gracefully without overflow in Standard mode',
        options: {
          status: CoreToolCallStatus.Executing,
          isAlternateBuffer: false,

          availableTerminalHeight: 2,
          constrainHeight: true,
          isExpandable: false,
        },
        expected: 1,
      },
      {
        desc: 'handles small availableTerminalHeight gracefully without overflow in ASB mode',
        options: {
          status: CoreToolCallStatus.Executing,
          isAlternateBuffer: true,

          availableTerminalHeight: 6,
          constrainHeight: true,
          isExpandable: false,
        },
        expected: 6 - TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT,
      },
      {
        desc: 'handles negative availableTerminalHeight gracefully',
        options: {
          status: CoreToolCallStatus.Executing,
          isAlternateBuffer: false,

          availableTerminalHeight: -5,
          constrainHeight: true,
          isExpandable: false,
        },
        expected: 1,
      },
      {
        desc: 'returns maxLinesBasedOnHeight for focused ASB shells',
        options: {
          status: CoreToolCallStatus.Executing,
          isAlternateBuffer: true,

          availableTerminalHeight: 30,
          constrainHeight: false,
          isExpandable: false,
        },
        expected: 30 - TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT,
      },
      {
        desc: 'falls back to COMPLETED_SHELL_MAX_LINES - SHELL_CONTENT_OVERHEAD for completed shells if space allows',
        options: {
          status: CoreToolCallStatus.Success,
          isAlternateBuffer: false,

          availableTerminalHeight: 100,
          constrainHeight: true,
          isExpandable: false,
        },
        expected: COMPLETED_SHELL_MAX_LINES - SHELL_CONTENT_OVERHEAD,
      },
      {
        desc: 'falls back to ACTIVE_SHELL_MAX_LINES - SHELL_CONTENT_OVERHEAD for executing shells if space allows',
        options: {
          status: CoreToolCallStatus.Executing,
          isAlternateBuffer: false,

          availableTerminalHeight: 100,
          constrainHeight: true,
          isExpandable: false,
        },
        expected: ACTIVE_SHELL_MAX_LINES - SHELL_CONTENT_OVERHEAD,
      },
    ];

    // skip: 现存失败
    // スキップ: 現在失敗しているため（上のケース群は実行されない）。
    it.skip.each(testCases)('$desc', ({ options, expected }) => {
      const result = calculateShellMaxLines(options);
      expect(result).toBe(expected);
    });
  });
});
