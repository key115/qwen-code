/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  getFileDiffFromResultDisplay,
  computeModelAddedAndRemovedLines,
} from './fileDiffUtils.js';
import type { FileDiff, ToolResultDisplay } from '../tools/tools.js';

// 【補足】このファイルの役割: fileDiffUtils.ts の 2 つのヘルパーの単体テスト。
// - getFileDiffFromResultDisplay: ツール実行結果の表示用データ（resultDisplay）から
//   ファイル差分情報（FileDiff）を安全に取り出す。tool-executor/streaming/pre-execution-gate.ts
//   で diffStat（追加/削除行数などの統計）を記録する際に使われる。
// - computeModelAddedAndRemovedLines: diffStat から「モデル（AI）が追加/削除した行数」だけを取り出す。
// resultDisplay は文字列や任意オブジェクトになりうるユニオン型なので、実行時チェックで
// 形が正しいときだけ FileDiff として扱うことを確認している。

describe('fileDiffUtils', () => {
  describe('getFileDiffFromResultDisplay', () => {
    // 【補足】不正な入力（undefined・文字列・diffStat 欠落）では undefined を返し、
    // 正しい形のときだけ「同じオブジェクト」をそのまま返す（コピーしない）ことを検証する。
    it('returns undefined if resultDisplay is undefined', () => {
      expect(getFileDiffFromResultDisplay(undefined)).toBeUndefined();
    });

    it('returns undefined if resultDisplay is not an object', () => {
      // 【補足】`as ToolResultDisplay` は型アサーション（Java のキャストに近いが実行時変換はしない）。
      // 型チェックを通すためだけに付けている。
      expect(
        getFileDiffFromResultDisplay('string' as ToolResultDisplay),
      ).toBeUndefined();
    });

    it('returns undefined if resultDisplay missing diffStat', () => {
      const resultDisplay = {
        fileName: 'file.txt',
      };
      expect(
        getFileDiffFromResultDisplay(resultDisplay as ToolResultDisplay),
      ).toBeUndefined();
    });

    it('returns the FileDiff object if structure is valid', () => {
      const validDiffStat = {
        model_added_lines: 1,
        model_removed_lines: 2,
        user_added_lines: 3,
        user_removed_lines: 4,
        model_added_chars: 10,
        model_removed_chars: 20,
        user_added_chars: 30,
        user_removed_chars: 40,
      };
      const resultDisplay = {
        fileName: 'file.txt',
        diffStat: validDiffStat,
      };

      const result = getFileDiffFromResultDisplay(
        resultDisplay as ToolResultDisplay,
      );
      // 【補足】toBe は参照の同一性（Java の ==）を検証する。toEqual なら値の等価性。
      expect(result).toBe(resultDisplay);
    });
  });

  // 【補足】describe 名は旧関数名のままだが、対象は computeModelAddedAndRemovedLines。
  // user_* の値は無視され、model_* の行数だけが返ることを確認する。
  describe('computeAddedAndRemovedLines', () => {
    it('returns 0 added and 0 removed if stats is undefined', () => {
      expect(computeModelAddedAndRemovedLines(undefined)).toEqual({
        addedLines: 0,
        removedLines: 0,
      });
    });

    it('correctly sums added and removed lines from stats', () => {
      const stats: FileDiff['diffStat'] = {
        model_added_lines: 10,
        model_removed_lines: 5,
        user_added_lines: 2,
        user_removed_lines: 1,
        model_added_chars: 100,
        model_removed_chars: 50,
        user_added_chars: 20,
        user_removed_chars: 10,
      };

      const result = computeModelAddedAndRemovedLines(stats);
      expect(result).toEqual({
        addedLines: 10,
        removedLines: 5,
      });
    });

    it('handles zero values correctly', () => {
      const stats: FileDiff['diffStat'] = {
        model_added_lines: 0,
        model_removed_lines: 0,
        user_added_lines: 0,
        user_removed_lines: 0,
        model_added_chars: 0,
        model_removed_chars: 0,
        user_added_chars: 0,
        user_removed_chars: 0,
      };

      const result = computeModelAddedAndRemovedLines(stats);
      expect(result).toEqual({
        addedLines: 0,
        removedLines: 0,
      });
    });
  });
});
