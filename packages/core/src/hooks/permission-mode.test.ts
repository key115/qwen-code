/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import { approvalModeToPermissionMode } from './permission-mode.js';
import { PermissionMode } from './types.js';

// 【補足】このファイルの役割: approvalModeToPermissionMode（permission-mode.ts）の単体テスト。
// Qwen Code 内部の承認モード（ApprovalMode: default / plan / auto-edit / auto / yolo）を、
// フック入力 JSON の permission_mode に載せる PermissionMode へ変換する関数。
// 呼び出し元は hooks/hookEventHandler.ts や agents/background-agent-resume.ts。

describe('approvalModeToPermissionMode', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // 各 ApprovalMode が対応する PermissionMode へ 1 対 1 で変換されることを検証。
  it.each([
    [ApprovalMode.DEFAULT, PermissionMode.Default],
    [ApprovalMode.PLAN, PermissionMode.Plan],
    [ApprovalMode.AUTO_EDIT, PermissionMode.AutoEdit],
    [ApprovalMode.AUTO, PermissionMode.Auto],
    [ApprovalMode.YOLO, PermissionMode.Yolo],
  ])('maps %s to %s', (mode, expected) => {
    expect(approvalModeToPermissionMode(mode)).toBe(expected);
  });

  // 【補足】未指定・空文字・未知の値は安全側の Default へフォールバックすることを検証。
  it.each([undefined, '', 'unknown'])('maps %s to default', (mode) => {
    expect(approvalModeToPermissionMode(mode)).toBe(PermissionMode.Default);
  });
});
