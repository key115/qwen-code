/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-workspace-activation.ts のケイパビリティ判定関数
// （isMeasuredWorkspaceCapability / isWorkspaceToolCapability）と、ケイパビリティダイジェスト定数の
// 単体テスト。ダイジェストは boot.capabilityDigest と照合され、ワーカーがどの機能群（ツール・
// 計測付きツール・Web ターミナル等）で動くかを決めるため、Java 制御プレーン側の値と一致し続ける必要がある。

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MEASURED_WORKSPACE_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
  isMeasuredWorkspaceCapability,
  isWorkspaceToolCapability,
} from './managed-workspace-activation.js';

describe('measured workspace capability predicates', () => {
  // 【補足】計測付き（measured）判定は、計測付きプロファイルとそのターミナル版の 2 つだけを真とし、
  // 通常のワークスペースプロファイルや未知のダイジェストは偽とすることを検証。
  it('admits both measured profiles and only those', () => {
    expect(
      isMeasuredWorkspaceCapability(MEASURED_WORKSPACE_CAPABILITY_DIGEST),
    ).toBe(true);
    expect(
      isMeasuredWorkspaceCapability(
        MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
      ),
    ).toBe(true);
    expect(isMeasuredWorkspaceCapability(WORKSPACE_CAPABILITY_DIGEST)).toBe(
      false,
    );
    expect(
      isMeasuredWorkspaceCapability(
        'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ),
    ).toBe(false);
  });

  // 【補足】ターミナル版プロファイルもワークスペースツールのケイパビリティとして扱われること。
  it('treats the terminal profile as a workspace tool capability', () => {
    expect(
      isWorkspaceToolCapability(MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST),
    ).toBe(true);
    expect(isWorkspaceToolCapability(WORKSPACE_CAPABILITY_DIGEST)).toBe(true);
  });

  it('derives the terminal digest from the canonical capability string', () => {
    // The Java control plane pins the same hex; a drift here would make the
    // relay refuse every terminal-capable binding.
    // Java 制御プレーンも同じ 16 進値を固定している。ここでずれると、中継（relay）が
    // ターミナル対応のバインディングをすべて拒否することになる。
    // 【補足】正規ケイパビリティ文字列の SHA-256 から再計算して定数と一致することを確かめている。
    expect(MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST).toBe(
      `sha256:${createHash('sha256')
        .update('managed-workspace-execution/2;web-terminal/1')
        .digest('hex')}`,
    );
  });
});
