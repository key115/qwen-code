/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { theme } from '../semantic-colors.js';
import {
  getApprovalModeIndicatorColor,
  getApprovalModePromptStyle,
} from './approvalModeVisuals.js';

// 【補足】このファイルの役割:
// - ./approvalModeVisuals.ts の 2 関数（承認モード ApprovalMode ごとの表示色・入力プロンプト記号）の単体テスト。
// - 承認モードは「ツール実行をどこまで自動承認するか」の設定（plan / default / auto-edit / auto / yolo）。
//   画面の色や記号だけでユーザーが今のモードを見分けられることが安全上重要なので、
//   「モード同士が見た目で区別できること」を検証している。
// - 期待値は theme（../semantic-colors.ts）のトークンと比較し、具体的な色コードには依存しない。

describe('approval mode visuals', () => {
  // 【補足】auto-edit（ファイル編集のみ自動承認）と auto（分類器 classifier が安全と判定したツールを自動承認）
  // が同じ色だと区別できないため、インジケーター色が別々であることを確認する。
  it('uses distinct colors for auto-edit and classifier auto mode', () => {
    expect(getApprovalModeIndicatorColor(ApprovalMode.AUTO_EDIT)).toBe(
      theme.status.warning,
    );
    expect(getApprovalModeIndicatorColor(ApprovalMode.AUTO)).toBe(
      theme.text.link,
    );
  });

  // 【補足】入力欄のプロンプト（色＋記号 '>'）も auto 専用のスタイルになっていることを確認する。
  // toEqual はオブジェクトの中身を再帰的に比較する（Java の equals 相当。toBe は参照/値の同一性）。
  it('gives classifier auto mode its own input styling', () => {
    expect(getApprovalModePromptStyle(ApprovalMode.AUTO_EDIT)).toEqual({
      color: theme.status.warningDim,
      prefix: '>',
    });
    expect(getApprovalModePromptStyle(ApprovalMode.AUTO)).toEqual({
      color: theme.text.link,
      prefix: '>',
    });
  });

  // 【補足】YOLO（全ツールを確認なしで実行する最も危険なモード）は記号を '*' に変え、
  // エラー系の色を使うことで 2 つの auto モードと見間違えないようにしている。
  it('keeps yolo visually separate from both auto modes', () => {
    expect(getApprovalModePromptStyle(ApprovalMode.YOLO)).toEqual({
      color: theme.status.errorDim,
      prefix: '*',
    });
  });
});
